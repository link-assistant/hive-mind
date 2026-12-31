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

import { promisify, TextDecoder } from 'util';
import { exec as execCallback } from 'child_process';
import { ghWithRateLimitRetry, isReadOnlyGhCommand } from '../rate-limit.mjs';
import { currentHost } from '../../git-hosting/context.mjs';
import { getProvider } from '../../git-hosting/index.mjs';
import { pipelineWorkflows } from '../../git-hosting/checks.mjs';
import { runShell } from '../../git-hosting/routing.mjs';
import { githubLimits } from '../../config/config.mjs';
import { workflowRunsForRef } from '../../../ci-state/lib/provider.mjs';
import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';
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
    if (!Number.isFinite(commitDate.getTime())) return { date: null, ageSeconds: null };
    const ageSeconds = Math.floor((Date.now() - commitDate.getTime()) / 1000);
    if (verbose) {
      console.log(`[VERBOSE] /merge: Commit ${sha.substring(0, 7)} date: ${dateStr} (${ageSeconds}s ago)`);
    }
    return { date: commitDate, ageSeconds };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error fetching commit date for ${sha}: ${summarizeLookupError(error)}`);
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
export async function checkPreviousPRCommitsHadCI(owner, repo, prNumber, headSha, verbose = false, read = exec) {
  try {
    // The PR endpoint can return just the last 250 commits. We need the
    // immediate predecessors, so require the requested head at the end.
    const { stdout: commits } = await read(`gh api "repos/${owner}/${repo}/pulls/${prNumber}/commits?per_page=100" --paginate --jq '.[].sha'`);
    const allShas = commits.trim().split(/\r?\n/);
    if (allShas.at(-1) !== headSha || new Set(allShas).size !== allShas.length || allShas.some(item => typeof item !== 'string' || !/^[a-f0-9]{7,64}$/i.test(item))) throw new Error('Incomplete commit history');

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
    let lookupFailed = false;

    for (const sha of commitsToCheck) {
      try {
        const { stdout } = await read(`gh api "repos/${owner}/${repo}/actions/runs?head_sha=${sha}&per_page=100" --paginate --slurp`);
        const count = workflowRunsForRef(JSON.parse(stdout), { sha }).length;
        if (count > 0) {
          commitsWithCI++;
        }
      } catch {
        lookupFailed = true;
      }
    }

    const hadPreviousCI = commitsWithCI > 0;

    if (verbose) {
      console.log(`[VERBOSE] /merge: PR #${prNumber} previous CI history: ${commitsWithCI}/${commitsToCheck.length} checked commits had workflow runs (sampled PR commits: ${allShas.length})`);
    }

    return { hadPreviousCI, previousCommitsWithCI: commitsWithCI, totalPreviousCommits: allShas.length >= 250 ? null : previousShas.length, ...(lookupFailed ? { lookupFailed } : {}) };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error checking previous PR commits CI history: ${summarizeLookupError(error)}`);
    }
    return { hadPreviousCI: false, previousCommitsWithCI: 0, totalPreviousCommits: 0, lookupFailed: true };
  }
}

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
export async function checkWorkflowsHavePRTriggers(owner, repo, verbose = false, ref = null, prContext = null, read = exec) {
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
    const { stdout: listJson } = await read(`gh api "repos/${owner}/${repo}/contents/.github/workflows${refParam}" --paginate --jq 'if type=="array" and length<1000 then [.[] | select(.name | test("\\\\.(yml|yaml)$")) | {name: .name, path: .path}] else error("incomplete directory") end'`);
    const files = JSON.parse(listJson);
    if (!Array.isArray(files) || files.some(file => typeof file?.name !== 'string' || !/^[^/]+\.ya?ml$/.test(file.name) || file.path !== '.github/workflows/' + file.name) || new Set(files.map(file => file.name)).size !== files.length) throw new Error('Invalid workflow directory inventory');

    if (files.length === 0) {
      if (verbose) console.log(`[VERBOSE] /merge: No workflow files in ${owner}/${repo}/.github/workflows/`);
      return { hasPRTriggers: false, hasWorkflowFiles: false, workflows: [] };
    }

    const results = [];
    const contents = [];

    for (const file of files) {
      const endpoint = '.github/workflows/' + encodeURIComponent(file.name);
      let content;
      try {
        const { stdout } = await read(`gh api "repos/${owner}/${repo}/contents/${endpoint}${refParam}" --jq '.content'`);
        const encoded = stdout.trim().replace(/^"|"$/g, '').replace(/\s/g, '');
        const bytes = Buffer.from(encoded, 'base64');
        if (!encoded || bytes.toString('base64') !== encoded) throw new Error();
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new Error('Workflow content unavailable. Verify read permissions and the selected revision.');
      }
      const parsed = parseWorkflowTriggers(content);
      if (!parsed.ok) throw new Error('Invalid workflow YAML. Check workflow events and filters.');
      contents.push({ name: file.name, path: file.path, content });
      const triggers = prTriggerKinds(parsed.events);
      if (triggers.length) results.push({ name: file.name, triggers });
      if (verbose) console.log(`[VERBOSE] /merge: Workflow ${file.name}: pr_triggers=[${triggers.join(', ')}]`);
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
      console.log(`[VERBOSE] /merge: Error checking workflow PR triggers: ${summarizeLookupError(error)}`);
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
export async function getPullRequestTriggerContext(owner, repo, prNumber, verbose = false, read = exec) {
  try {
    const readPr = async () => JSON.parse((await read(`gh api repos/${owner}/${repo}/pulls/${prNumber} --jq '{baseRef: .base.ref, headRef: .head.ref, headRepo: .head.repo.full_name, baseRepo: .base.repo.full_name, changedFiles: .changed_files, headSha: .head.sha}'`)).stdout);
    const pr = await readPr();
    let changedFiles = null;
    try {
      const { stdout: filesOut } = await read(`gh api "repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100" --paginate --jq '.[].filename | @json'`);
      const names = filesOut
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line));
      const current = await readPr();
      if (!pr.headSha || ['headSha', 'headRepo', 'baseRepo', 'baseRef', 'headRef', 'changedFiles'].some(key => pr[key] !== current[key])) return null;
      if (names.length === pr.changedFiles && new Set(names).size === names.length && names.every(name => typeof name === 'string' && name.length)) changedFiles = names;
    } catch {
      if (verbose) console.log(`[VERBOSE] /merge: Changed files unavailable for PR #${prNumber}. Assuming path filters match.`);
    }
    const isFork = Boolean(pr.headRepo && pr.baseRepo && pr.headRepo.toLowerCase() !== pr.baseRepo.toLowerCase());
    return { baseRef: pr.baseRef || null, headRef: pr.headRef || null, isFork, changedFiles, headSha: pr.headSha || null };
  } catch (error) {
    if (verbose) console.log(`[VERBOSE] /merge: Could not read PR #${prNumber} for trigger matching: ${summarizeLookupError(error)}`);
    return null;
  }
}

const summarizeLookupError = error => {
  const lines = `${error?.stderr || ''}\n${error?.message || ''}`
    .split('\n')
    .map(line => line.replace(/^gh:\s*/, '').trim())
    .filter(line => line && !/^Command failed:/.test(line));
  const line = sanitizeCredentialText(lines[0] || 'unknown error');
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
