#!/usr/bin/env node
/**
 * GitHub Merge Queue CI Signal Helpers
 *
 * Helpers for distinguishing genuine "CI not triggered" from race conditions in
 * the auto-merge loop. Split from lib/github/merge/merge.mjs to keep that file under
 * the 1500-line CI limit (issue #1690 push).
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1480
 * @see https://github.com/link-assistant/hive-mind/issues/1503
 * @see https://github.com/link-assistant/hive-mind/issues/1690
 */

import { promisify } from 'util';
import { exec as execCallback } from 'child_process';
import { ghWithRateLimitRetry, isReadOnlyGhCommand } from '../rate-limit.mjs';
import { currentHost } from '../../git-hosting/context.mjs';
import { getProvider } from '../../git-hosting/index.mjs';
import { pipelineWorkflows } from '../../git-hosting/checks.mjs';
import { runShell } from '../../git-hosting/routing.mjs';
import { githubLimits } from '../../config/config.mjs';
import { analyzeWorkflowFiles, parseWorkflowTriggers, prTriggerKinds } from '../../../ci-state/lib/workflow-triggers.mjs';

const execRaw = promisify(execCallback);
// Issue #1726: rate-limit safe gh wrapper.
// hive-exec-timeout-ok: every call gets githubLimits.execTimeoutMs unless it passes its own timeout
const exec = (cmd, opts) =>
  ghWithRateLimitRetry(() => runShell(execRaw, cmd, { timeout: githubLimits.execTimeoutMs, ...opts }), {
    label: `gh exec (${cmd.split(/\s+/).slice(0, 3).join(' ')})`,
    retryTruncatedReply: isReadOnlyGhCommand(cmd),
  });

/**
 * Get the committed date of a specific commit from GitHub API
 * Issue #1480: Used to determine how recently a commit was pushed, to distinguish between
 * "CI not yet registered in API" (race condition) and "CI definitively not triggered"
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {string} sha - Commit SHA
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{date: Date|null, ageSeconds: number|null}>}
 */
export async function getCommitDate(owner, repo, sha, verbose = false) {
  try {
    const { stdout } = await exec(`gh api repos/${owner}/${repo}/commits/${sha} --jq '.commit.committer.date'`);
    const dateStr = stdout.trim();
    if (!dateStr) {
      return { date: null, ageSeconds: null };
    }
    const commitDate = new Date(dateStr);
    const ageSeconds = Math.floor((Date.now() - commitDate.getTime()) / 1000);
    if (verbose) {
      console.log(`[VERBOSE] /merge: Commit ${sha.substring(0, 7)} date: ${dateStr} (${ageSeconds}s ago)`);
    }
    return { date: commitDate, ageSeconds };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error fetching commit date for ${sha}: ${error.message}`);
    }
    return { date: null, ageSeconds: null };
  }
}

/**
 * Check if any previous commits in a PR had workflow runs triggered.
 * Issue #1480: If earlier commits in the same PR triggered CI, we should expect CI
 * for the HEAD commit too (unless conditions changed). This provides an additional
 * signal that CI should be expected and avoids false "CI not triggered" conclusions.
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @param {string} headSha - Current HEAD SHA (to exclude from check)
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{hadPreviousCI: boolean, previousCommitsWithCI: number, totalPreviousCommits: number}>}
 */
export async function checkPreviousPRCommitsHadCI(owner, repo, prNumber, headSha, verbose = false) {
  try {
    // Get all commits in the PR
    const { stdout: commitsJson } = await exec(`gh api "repos/${owner}/${repo}/pulls/${prNumber}/commits" --paginate --jq '[.[].sha]'`);
    const allShas = JSON.parse(commitsJson.trim() || '[]');

    // Exclude the current HEAD SHA
    const previousShas = allShas.filter(sha => sha !== headSha);

    if (previousShas.length === 0) {
      if (verbose) {
        console.log(`[VERBOSE] /merge: PR #${prNumber} has no previous commits to check for CI history`);
      }
      return { hadPreviousCI: false, previousCommitsWithCI: 0, totalPreviousCommits: 0 };
    }

    // Check the most recent previous commits (limit to last 3 to avoid excessive API calls)
    const commitsToCheck = previousShas.slice(-3);
    let commitsWithCI = 0;

    for (const sha of commitsToCheck) {
      try {
        const { stdout } = await exec(`gh api "repos/${owner}/${repo}/actions/runs?head_sha=${sha}&per_page=100" --paginate --slurp`);
        const count = JSON.parse(stdout.trim() || '[]').reduce((sum, page) => sum + (page.workflow_runs?.length || 0), 0);
        if (count > 0) {
          commitsWithCI++;
        }
      } catch {
        // Skip errors for individual commits
      }
    }

    const hadPreviousCI = commitsWithCI > 0;

    if (verbose) {
      console.log(`[VERBOSE] /merge: PR #${prNumber} previous CI history: ${commitsWithCI}/${commitsToCheck.length} checked commits had workflow runs (total PR commits: ${allShas.length})`);
    }

    return { hadPreviousCI, previousCommitsWithCI: commitsWithCI, totalPreviousCommits: previousShas.length };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error checking previous PR commits CI history: ${error.message}`);
    }
    return { hadPreviousCI: false, previousCommitsWithCI: 0, totalPreviousCommits: 0 };
  }
}

const REGEX_PR_TRIGGERS = [/\bon:\s*\n\s+pull_request/m, /\bon:\s*\[.*pull_request.*\]/m, /\bon:\s*pull_request\b/m, /\bpull_request_target\b/m];
const REGEX_PUSH_TRIGGERS = [/\bon:\s*\n\s+push/m, /\bon:\s*\[.*push.*\]/m, /\bon:\s*push\b/m];

/**
 * Trigger kinds (`pull_request`, `push`) of one workflow file. Issue #4258: read
 * with a YAML parser, so a commented-out `# pull_request:` is not a trigger;
 * the older regex scan is kept only for files the parser rejects.
 */
const workflowTriggerKinds = content => {
  const parsed = parseWorkflowTriggers(content);
  if (parsed.ok) return { kinds: prTriggerKinds(parsed.events), nonPrEvents: Object.keys(parsed.events).filter(event => !['pull_request', 'pull_request_target', 'push'].includes(event)) };
  const kinds = [];
  if (REGEX_PR_TRIGGERS.some(pattern => pattern.test(content))) kinds.push('pull_request');
  if (REGEX_PUSH_TRIGGERS.some(pattern => pattern.test(content))) kinds.push('push');
  return { kinds, nonPrEvents: [], parseError: parsed.error };
};

/**
 * Check if any workflow files in the repository have PR-related triggers
 * Issue #1480: Used as additional signal to determine if CI should run on PRs.
 * Parses .github/workflows/*.yml files from the repository content API.
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {boolean} verbose - Whether to log verbose output
 * @param {string|null} ref - Commit SHA (preferred) or branch to read the workflow files at.
 *   Issue #3922: pass the PR head SHA — a fork's branch name does not exist in the upstream
 *   repository and the contents API answers 404, while the head SHA resolves there.
 * @param {{baseRef?: string, headRef?: string, isFork?: boolean, changedFiles?: string[]|null}|null} [prContext]
 *   Issue #4258: when given, `branches`, `paths`, `types` and fork rules are matched against this
 *   pull request: `workflows` lists only the workflows that would run for it, `skippedWorkflows`
 *   the others with the reason, and `analysis` the full analyzeWorkflowFiles result.
 * @returns {Promise<{hasPRTriggers: boolean, hasWorkflowFiles: boolean, workflows: Array<{name: string, triggers: string[]}>, skippedWorkflows?: Array<{name: string, reasons: string[]}>, analysis?: Object, lookupFailed?: boolean, lookupError?: string, ref?: string|null}>}
 */
export async function checkWorkflowsHavePRTriggers(owner, repo, verbose = false, ref = null, prContext = null) {
  try {
    if (currentHost().name !== 'github') {
      // A GitHub trigger parser cannot safely rule out a native pipeline
      // (including remote GitLab includes). Keep waiting when CI is configured.
      const configured = await pipelineWorkflows(getProvider(), { owner, repo }, ref);
      const workflows = configured.map(({ name }) => ({ name, triggers: ['pipeline'] }));
      return { hasPRTriggers: workflows.length > 0, hasWorkflowFiles: workflows.length > 0, workflows };
    }
    // Issue #1503: Support querying workflow files from a specific branch (ref)
    const refParam = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    // List workflow files in .github/workflows/ (uses ref if provided, otherwise default branch)
    const { stdout: listJson } = await exec(`gh api "repos/${owner}/${repo}/contents/.github/workflows${refParam}" --paginate --jq '[.[] | select(.name | test("\\\\.(yml|yaml)$")) | {name: .name, download_url: .download_url, path: .path}]'`);
    const files = JSON.parse(listJson.trim() || '[]');

    if (files.length === 0) {
      if (verbose) console.log(`[VERBOSE] /merge: No workflow files in ${owner}/${repo}/.github/workflows/`);
      return { hasPRTriggers: false, hasWorkflowFiles: false, workflows: [] };
    }

    const results = [];
    const contents = [];

    for (const file of files) {
      try {
        // Issue #1503: Fetch file content using same ref parameter for branch-specific workflows
        const { stdout: contentJson } = await exec(`gh api "repos/${owner}/${repo}/contents/${file.path}${refParam}" --jq '.content'`);
        const content = Buffer.from(contentJson.trim().replace(/"/g, ''), 'base64').toString('utf-8');
        contents.push({ name: file.name, path: file.path, content });

        const { kinds: triggers, nonPrEvents, parseError } = workflowTriggerKinds(content);
        if (triggers.length > 0) {
          results.push({ name: file.name, triggers });
        }

        if (verbose) {
          console.log(`[VERBOSE] /merge: Workflow ${file.name}: pr_triggers=[${triggers.join(', ')}], non_pr_triggers=[${nonPrEvents.join(', ')}]${parseError ? ` (YAML error, regex fallback: ${parseError})` : ''}`);
        }
      } catch (fileError) {
        if (verbose) {
          console.log(`[VERBOSE] /merge: Error reading workflow file ${file.name}: ${fileError.message}`);
        }
      }
    }

    if (prContext) {
      const analysis = analyzeWorkflowFiles(contents, prContext);
      const byName = new Map(analysis.workflows.map(workflow => [workflow.name, workflow]));
      const workflows = results.filter(workflow => byName.get(workflow.name)?.wouldTrigger !== false);
      const skippedWorkflows = results.filter(workflow => byName.get(workflow.name)?.wouldTrigger === false).map(workflow => ({ name: workflow.name, reasons: byName.get(workflow.name).reasons }));
      if (verbose) {
        for (const skipped of skippedWorkflows) console.log(`[VERBOSE] /merge: Workflow ${skipped.name} would not run for this pull request: ${skipped.reasons.join('; ')}`);
        console.log(`[VERBOSE] /merge: ${workflows.length}/${files.length} workflow files would run for this pull request`);
      }
      return { hasPRTriggers: workflows.length > 0, hasWorkflowFiles: true, workflows, skippedWorkflows, analysis };
    }

    const hasPRTriggers = results.length > 0;

    if (verbose) {
      console.log(`[VERBOSE] /merge: ${results.length}/${files.length} workflow files have PR/push triggers`);
    }

    return { hasPRTriggers, hasWorkflowFiles: true, workflows: results };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error checking workflow PR triggers: ${error.message}`);
    }
    // On error, assume workflows might have PR triggers (safer: avoids false positives).
    // Issue #3922: say so — callers printed an empty "()" trigger list for this fallback.
    const lookupError = summarizeLookupError(error);
    return { hasPRTriggers: true, hasWorkflowFiles: true, workflows: [], lookupFailed: true, lookupError, ref };
  }
}

/**
 * Issue #4258: what the trigger matcher needs to know about a pull request —
 * base and head branch, fork or not, and the changed files (null when GitHub
 * truncates the list, so path filters are then assumed to match).
 * @returns {Promise<{baseRef: string|null, headRef: string|null, isFork: boolean, changedFiles: string[]|null, headSha: string|null}|null>} null when the PR cannot be read
 */
export async function getPullRequestTriggerContext(owner, repo, prNumber, verbose = false) {
  try {
    const { stdout } = await exec(`gh api repos/${owner}/${repo}/pulls/${prNumber} --jq '{baseRef: .base.ref, headRef: .head.ref, headRepo: .head.repo.full_name, baseRepo: .base.repo.full_name, changedFiles: .changed_files, headSha: .head.sha}'`);
    const pr = JSON.parse(stdout.trim());
    let changedFiles = null;
    try {
      const { stdout: filesOut } = await exec(`gh api "repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100" --paginate --jq '.[].filename'`);
      const names = filesOut
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean);
      // The files endpoint stops at 3000 entries; a shorter list than changed_files is incomplete.
      changedFiles = typeof pr.changedFiles === 'number' && names.length < pr.changedFiles ? null : names;
    } catch (filesError) {
      if (verbose) console.log(`[VERBOSE] /merge: Could not list files of PR #${prNumber}: ${filesError.message}`);
    }
    const isFork = Boolean(pr.headRepo && pr.baseRepo && pr.headRepo.toLowerCase() !== pr.baseRepo.toLowerCase());
    return { baseRef: pr.baseRef || null, headRef: pr.headRef || null, isFork, changedFiles, headSha: pr.headSha || null };
  } catch (error) {
    if (verbose) console.log(`[VERBOSE] /merge: Could not read PR #${prNumber} for trigger matching: ${error.message}`);
    return null;
  }
}

const summarizeLookupError = error => {
  const lines = `${error?.stderr || ''}\n${error?.message || ''}`
    .split('\n')
    .map(line => line.replace(/^gh:\s*/, '').trim())
    .filter(line => line && !/^Command failed:/.test(line));
  const line = lines[0] || 'unknown error';
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

/**
 * Issue #3922: human-readable list of the workflows that have PR/push triggers, or why the
 * list is unknown, for the "workflows have PR/push triggers (…)" wait messages.
 * @param {{workflows?: Array<{name: string}>, lookupFailed?: boolean, lookupError?: string, ref?: string|null}} prTriggers
 * @returns {string}
 */
export const describeWorkflowTriggers = prTriggers => {
  if (prTriggers?.lookupFailed) {
    const at = prTriggers.ref ? ` at ${/^[0-9a-f]{40}$/i.test(prTriggers.ref) ? prTriggers.ref.slice(0, 7) : prTriggers.ref}` : '';
    return `workflow files could not be read${at}: ${prTriggers.lookupError || 'unknown error'}; assuming they do`;
  }
  const names = (prTriggers?.workflows || []).map(workflow => workflow.name).filter(Boolean);
  return names.length > 0 ? names.join(', ') : 'none listed';
};
