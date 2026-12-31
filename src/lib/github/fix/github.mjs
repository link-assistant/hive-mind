import { checkTaskStop } from '../../cli/tasks/pause-marker.mjs';
/**
 * GitHub-backed data collection shared by every `/fix` mode (issues #1733 and
 * #2184).
 *
 * `/fix --ci-cd` and `/fix --update-all-dependencies` both start by asking
 * GitHub the same questions — what languages does this repository use, what is
 * its default branch, what is the latest commit on it — and only then diverge
 * into mode-specific queries (workflow runs vs. the manifest inventory). These
 * helpers were originally private to `lib/cli/fix/ci-cd-issue.mjs`; they live here
 * so the second mode reuses them instead of copying them.
 *
 * Every getter degrades to a neutral value (`{}`, `null`, `[]`) and reports the
 * failure through `warn`, because a missing permission on one endpoint must not
 * stop the issue from being generated from the data that *was* readable.
 */

import { checksForHead, statusesForHead } from '../../../ci-state/lib/provider.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
import { execFile } from 'node:child_process';
import { describeChildExit } from '../../runtime/child-exit.mjs';
import { wrapRunnerWithGitHubRetry } from '../rate-limit.mjs';

/** Run a command and resolve with its captured output or process status. */
async function spawnCommand(command, args, options = {}) {
  await checkTaskStop(options.signal);
  return new Promise(resolve => {
    // The task CLI also uses this runner for full start-agent sessions.
    // Only short probes and hosting commands use the API deadline.
    const timeout = ['gh', 'git', 'which', 'where', process.execPath].includes(command) ? 60000 : 0;
    const child = execFile(command, args, { timeout, maxBuffer: 16 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      // Preserve ENOENT for the host adapter. The execFile error message
      // includes the entire command, potentially including private input.
      resolve({ code: error ? (error.code ?? 1) : 0, signal: error?.signal ?? null, stdout, stderr });
    });
    child.stdin?.end();
  });
}

/**
 * The default runner: `spawnCommand` with every GitHub operation (`gh ...`,
 * network git) retried through the shared loop (issue #3552).
 */
export const runCommand = wrapRunnerWithGitHubRetry(spawnCommand);

/** Run a command through `run` and return trimmed stdout, throwing on failure. */
export async function commandOutput(run, command, args) {
  const result = await run(command, args);
  if (result.code !== 0 || result.signal) {
    const output = `${result.stderr?.toString() || ''}${result.stdout?.toString() || ''}`.trim();
    // Issue #2135: `describeChildExit` names a signal instead of "code null".
    throw Object.assign(new Error(output || describeChildExit({ command, code: result.code, signal: result.signal })), { code: result.code, signal: result.signal });
  }
  return result.stdout.trim();
}

/**
 * Fetch JSON from a `gh api` endpoint, returning `fallback` and warning when
 * the call fails. `label` completes the sentence "Could not <label>".
 */
async function ghJson({ run, warn, endpoint, jq = null, label, fallback, paginate = false }) {
  try {
    const args = ['api', endpoint];
    if (paginate) args.push('--paginate', '--slurp');
    if (jq) args.push('--jq', jq);
    const output = await commandOutput(run, 'gh', args);
    const value = output ? JSON.parse(output) : null;
    if (value == null || value.error || value.errors) throw new Error('Empty or rejected API response');
    return value;
  } catch (error) {
    warn('Could not ' + label + '. ' + diagnoseFailure(label, error).message);
    return fallback;
  }
}

/** Byte-weighted language map from GitHub Linguist (`{ "JavaScript": 1234 }`). */
export async function detectLanguages(repository, run, warn) {
  return ghJson({ run, warn, endpoint: `repos/${repository.fullName}/languages`, label: 'detect languages', fallback: {} });
}

/** Name of the repository's default branch, or null. */
export async function getDefaultBranch(repository, run, warn) {
  try {
    return await commandOutput(run, 'gh', ['api', `repos/${repository.fullName}`, '--jq', '.default_branch']);
  } catch (error) {
    warn(diagnoseFailure('determine default branch', error).message);
    return null;
  }
}

/** `{ sha, message, url, date }` of the latest commit on `branch`, or null. */
export async function getLatestCommit(repository, branch, run, warn) {
  if (!branch) return null;
  return ghJson({
    run,
    warn,
    endpoint: `repos/${repository.fullName}/commits/${branch}`,
    jq: '{sha: .sha, message: .commit.message, url: .html_url, date: .commit.committer.date}',
    label: 'fetch latest commit',
    fallback: null,
  });
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

// `gh api --paginate --slurp` wraps the response object from every page in an
// array. GitHub caps filtered workflow-run searches at 1,000 results, but this
// avoids silently inspecting only the first 100. Mocks may return the already
// flattened array, so accept both shapes.
function normalizeWorkflowRuns(value) {
  const pages = asArray(value);
  const runs = pages.some(page => Array.isArray(page?.workflow_runs)) ? pages.flatMap(page => asArray(page?.workflow_runs)) : pages;
  return runs.filter(Boolean).map(item => ({
    id: item.id,
    name: item.name,
    workflow_id: item.workflow_id,
    path: item.path,
    status: item.status,
    conclusion: item.conclusion,
    html_url: item.html_url,
    head_branch: item.head_branch,
    head_sha: item.head_sha,
    event: item.event,
    created_at: item.created_at,
    run_attempt: item.run_attempt,
  }));
}

function completePages(pages, key) {
  if (!Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page?.[key]) || page.error || page.errors || page.truncated || page[key].some(item => !item?.id))) return false;
  const rows = pages.flatMap(page => page[key]);
  const count = rows.length;
  if (new Set(rows.map(row => String(row.id))).size !== count) return false;
  if (key === 'workflows' && rows.some(row => !['active', 'deleted', 'disabled_fork', 'disabled_inactivity', 'disabled_manually'].includes(row.state))) return false;
  if (key === 'workflow_runs' && rows.some(row => !row.workflow_id || !row.head_branch || !(row.status || row.conclusion))) return false;
  return pages.every(page => page.total_count == null || page.total_count === count);
}

function history(pages) {
  if (!Array.isArray(pages)) return { state: 'unavailable', runs: [] };
  const valid = pages.filter(page => Array.isArray(page?.workflow_runs));
  return { state: completePages(pages, 'workflow_runs') ? 'complete' : 'incomplete', runs: normalizeWorkflowRuns(valid).filter(item => item.id) };
}

/** Workflows GitHub currently considers active in the repository. */
export async function getActiveWorkflows(repository, run, warn) {
  const pages = await ghJson({
    run,
    warn,
    endpoint: `repos/${repository.fullName}/actions/workflows?per_page=100`,
    label: 'fetch active CI/CD workflows',
    fallback: null,
    paginate: true,
  });
  if (!completePages(pages, 'workflows')) return null;
  return asArray(pages)
    .flatMap(page => asArray(page?.workflows))
    .filter(workflow => workflow?.state === 'active')
    .map(workflow => ({ id: workflow.id, name: workflow.name, path: workflow.path, state: workflow.state }));
}

/**
 * Latest default-branch run of every active workflow.
 *
 * GitHub caps a filtered combined run search at 1,000 results. A noisy
 * workflow (Dependabot in issue #2286) can crowd a quieter required workflow
 * out of that window, while offset pages can shift as new runs arrive.
 *
 * The workflow-specific `branch=` search is also eventually consistent: it
 * returned run 35013947631 while the unfiltered endpoint already returned the
 * newer main run 35644890960. Read each workflow's time-ordered runs and apply
 * the branch check locally. Usually page one is enough; continue only until a
 * default-branch run is found. The server-side filter is a last resort after
 * GitHub's 1,000-result search boundary.
 */
export async function getLatestRunsForWorkflows(repository, branch, workflows, run, warn) {
  if (!branch || !Array.isArray(workflows) || workflows.length === 0) return [];
  const pageSize = 100;
  const maxPages = 10;
  const responses = await Promise.all(
    workflows.map(async workflow => {
      const seen = new Set();
      const invalidRun = item => {
        if (!item?.id || !item.head_branch || item.workflow_id !== workflow.id || !(item.status || item.conclusion) || seen.has(item.id)) return true;
        seen.add(item.id);
        return false;
      };
      for (let page = 1; page <= maxPages; page += 1) {
        const response = await ghJson({
          run,
          warn,
          endpoint: `repos/${repository.fullName}/actions/workflows/${workflow.id}/runs?per_page=${pageSize}&page=${page}`,
          label: `fetch ${workflow.name || workflow.id} runs while finding branch ${branch}`,
          fallback: null,
        });
        if (!Array.isArray(response?.workflow_runs) || response.truncated || response.workflow_runs.some(invalidRun)) return null;
        const pageRuns = normalizeWorkflowRuns([response]);
        const branchRun = pageRuns.find(item => item.head_branch === branch);
        if (branchRun) return branchRun;
        if (pageRuns.length < pageSize) return response.total_count > (page - 1) * pageSize + pageRuns.length ? null : undefined;
      }

      // If one workflow produced more than 1,000 newer runs on other branches,
      // its possibly stale branch index is still better than omitting it.
      const response = await ghJson({
        run,
        warn,
        endpoint: `repos/${repository.fullName}/actions/workflows/${workflow.id}/runs?branch=${encodeURIComponent(branch)}&per_page=1`,
        label: `fetch the latest indexed ${workflow.name || workflow.id} run for branch ${branch}`,
        fallback: null,
      });
      if (!Array.isArray(response?.workflow_runs) || response.truncated || response.workflow_runs.some(invalidRun)) return null;
      return normalizeWorkflowRuns([response]).find(item => item.head_branch === branch) || null;
    })
  );
  // Returning the successful subset would look authoritative while silently
  // omitting a workflow. Let the caller use the combined-history fallback if
  // any individual query failed.
  if (responses.some(response => response === null)) return null;
  return responses.filter(Boolean).sort((a, b) => (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0));
}

/** Actions runs triggered by a specific commit. */
export async function getRunsForCommit(repository, sha, run, warn) {
  if (!sha) return history(null);
  const pages = await ghJson({ run, warn, endpoint: `repos/${repository.fullName}/actions/runs?head_sha=${sha}&per_page=100`, label: 'fetch CI/CD runs', fallback: null, paginate: true });
  const result = history(pages);
  const matching = result.runs.filter(item => item.head_sha === sha);
  if (matching.length !== result.runs.length) return { state: 'incomplete', runs: matching };
  return result;
}

/** Recent Actions runs on a branch (the primary CI/CD health source). */
export async function getRecentBranchRuns(repository, branch, run, warn) {
  if (!branch) return history(null);
  const pages = await ghJson({
    run,
    warn,
    endpoint: `repos/${repository.fullName}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=100`,
    label: `fetch recent CI/CD runs for branch ${branch}`,
    fallback: null,
    paginate: true,
  });
  return history(pages);
}

/**
 * One page of the most recent Actions runs on a branch, or `null` when the
 * request failed (issue #3326). Used for polling, so it never paginates: runs
 * that are still pending are always among the newest ones. The server-side
 * `branch=` filter is eventually consistent, so the branch is re-checked here.
 */
export async function getBranchRunsSnapshot(repository, branch, run, warn) {
  if (!branch) return [];
  const response = await ghJson({
    run,
    warn,
    endpoint: `repos/${repository.fullName}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=100`,
    label: `fetch the latest CI/CD runs for branch ${branch}`,
    fallback: null,
  });
  if (!Array.isArray(response?.workflow_runs) || response.truncated || response.workflow_runs.some(item => !item?.id)) return null;
  return normalizeWorkflowRuns([response]).filter(item => !item.head_branch || item.head_branch === branch);
}

/**
 * Every file path in the repository at `branch` (issue #2184).
 *
 * The recursive tree endpoint answers "which package manifests exist, and
 * where" in a single request — the alternative, one Contents call per candidate
 * filename per directory, does not scale to a polyglot monorepo. GitHub caps
 * the response and sets `truncated: true` when it does; the caller is told so it
 * can say in the generated issue that the manifest list may be incomplete.
 */
export async function getRepositoryFiles(repository, branch, run, warn) {
  if (!branch) return { files: [], truncated: true };
  const tree = await ghJson({
    run,
    warn,
    endpoint: `repos/${repository.fullName}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    jq: '{truncated: .truncated, files: [.tree[] | select(.type == "blob") | .path]}',
    label: 'list repository files',
    fallback: null,
  });
  if (!Array.isArray(tree?.files) || tree.files.some(file => typeof file !== 'string' || !file)) {
    if (tree !== null) warn('Could not list repository files. Incomplete tree response.');
    return { files: [], truncated: true };
  }
  return { files: tree.files, truncated: Boolean(tree.truncated) };
}

/** External checks and commit statuses for a GitHub head, excluding Actions runs. */
export async function getHeadChecks(repository, sha, run) {
  if (!repository.url.startsWith('https://github.com/')) return [];
  const root = `repos/${repository.fullName}/commits/${sha}`;
  const pages = async path => JSON.parse(await commandOutput(run, 'gh', ['api', `${root}/${path}?per_page=100`, '--paginate', '--slurp']));
  const checks = checksForHead(await pages('check-runs'), sha).filter(check => check.app.slug !== 'github-actions');
  checks.push(...statusesForHead(await pages('status'), sha));
  return checks.map(check => ({ ...check, head_sha: sha }));
}

/** Unified comparison across a complete dependency update, including merges. */
export async function getCommitDiff(repository, before, after, run) {
  const diff = await commandOutput(run, 'gh', ['api', `repos/${repository.fullName}/compare/${before}...${after}`, '-H', 'Accept: application/vnd.github.diff']);
  // The REST fallback for installations without gh returns JSON.
  if (!diff.startsWith('{')) return diff;
  const { files } = JSON.parse(diff);
  if (files.length >= 300) throw new Error('GitHub dependency comparison may be truncated');
  return files.map(file => `diff --git a/${file.filename} b/${file.filename}\n${file.patch || ''}`).join('\n');
}
