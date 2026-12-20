#!/usr/bin/env node
import { fetchJsonWithRetry } from '../src/network-retry.lib.mjs';

/**
 * Detect code changes for CI/CD pipeline
 *
 * This script detects what types of files have changed between two commits
 * and outputs the results for use in GitHub Actions workflow conditions.
 *
 * Key behavior:
 * - For PR synchronize events: compares GitHub's before..after PR head update
 *   range, so all commits from the latest push control whether expensive CI jobs
 *   rerun -- but only when the previous head was actually tested. See
 *   `previousHeadWasTested` below; issue #2198. If the event SHAs are
 *   unavailable, it falls back to GitHub Actions' synthetic merge commit and
 *   compares HEAD^2^..HEAD^2.
 * - For PR opened/reopened events: compares the full PR head against base branch
 * - For pushes: compares the push range before..after when the previous head
 *   (`before`) has a successful run of this workflow. When it does not, the
 *   range widens back to the newest ancestor with a successful push run, so a
 *   docs-only or unrelated push cannot turn a red main green (issue #4221).
 *   Without workflow context it compares HEAD against HEAD^.
 * - Uses positive matching to detect code changes (only files matching known
 *   code extensions are considered code), so unknown file types like .gitkeep
 *   are naturally excluded without needing explicit exclusion rules (issue #1528)
 *
 * Files NOT considered code changes (don't require changesets):
 * - Any file not matching codePattern (e.g., .gitkeep, .txt, etc.)
 * - Markdown files (*.md) in any folder
 * - .changeset/ folder (changeset metadata)
 * - data/ folder (data files)
 * - docs/ folder (documentation)
 * - experiments/ folder (experimental scripts)
 *
 * Usage:
 *   node scripts/detect-code-changes.mjs
 *
 * Environment variables (set by GitHub Actions):
 *   - GITHUB_EVENT_NAME: 'pull_request' or 'push'
 *   - GITHUB_EVENT_ACTION: PR activity type, e.g. 'opened' or 'synchronize'
 *   - GITHUB_BASE_SHA: Base commit SHA for PR
 *   - GITHUB_HEAD_SHA: Head commit SHA for PR
 *   - GITHUB_BEFORE_SHA: Previous PR head SHA for synchronize events
 *   - GITHUB_AFTER_SHA: New PR head SHA for synchronize events
 *   - GITHUB_REF_NAME: Branch of a push event; used to find its last green head
 *
 * Outputs (written to GITHUB_OUTPUT):
 *   - mjs: 'true' if any .mjs files changed
 *   - package: 'true' if package.json changed
 *   - docs: 'true' if any .md files changed
 *   - workflow: 'true' if any .github/workflows/ files changed
 *   - docker: 'true' if image definitions, packaged runtime/dependencies, startup or image verification inputs changed
 *   - code: 'true' if any code files changed (excludes docs, changesets, experiments, data)
 *   - helm: 'true' if any helm/ files changed
 *   - run-checks: 'false' for PR ranges with no changes except .gitkeep placeholders
 *   - compare-base: the commit the changed files were diffed from, when known.
 *     validate-docs reuses it so its language-sync check covers the same range.
 */

import { execFileSync, execSync } from 'child_process';
import { appendFileSync } from 'fs';
import { execSyncWithRetry } from '../src/github-operation-retry.lib.mjs'; // Issue #3552: fetches retry transient faults

/**
 * Execute a shell command and return trimmed output
 * @param {string} command - The command to execute
 * @returns {string} - The trimmed command output
 */
function exec(command) {
  try {
    return execSync(command, { encoding: 'utf-8' }).trim();
  } catch (error) {
    console.error(`Error executing command: ${command}`);
    console.error(error.message);
    return '';
  }
}

/**
 * Check if a value is a commit SHA-like string from GitHub's event payload.
 * @param {string|undefined} value - Candidate SHA
 * @returns {boolean} True when the value looks like a Git commit SHA
 */
function isSha(value) {
  return typeof value === 'string' && /^[0-9a-f]{7,40}$/i.test(value);
}

/**
 * Check if a SHA is GitHub's all-zero sentinel for a missing previous commit.
 * @param {string|undefined} value - Candidate SHA
 * @returns {boolean} True when the value is only zeroes
 */
function isZeroSha(value) {
  return typeof value === 'string' && /^0+$/.test(value);
}

/**
 * Check whether a Git revision exists locally.
 * @param {string} ref - Git revision
 * @returns {boolean} True when the revision exists
 */
function commitExists(ref) {
  try {
    execSync(`git cat-file -e ${ref}^{commit}`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensure a commit SHA from GitHub's event payload is available locally.
 * @param {string|undefined} sha - Commit SHA
 * @param {string} label - Human-readable label for logs
 * @returns {boolean} True when the commit can be used
 */
function ensureShaAvailable(sha, label) {
  if (!isSha(sha) || isZeroSha(sha)) {
    return false;
  }

  if (commitExists(sha)) {
    return true;
  }

  console.log(`${label} commit ${sha} not available locally, attempting fetch...`);
  try {
    execSyncWithRetry(`git fetch origin ${sha}`, { stdio: 'inherit' });
  } catch (error) {
    console.log(`Could not fetch ${label} commit ${sha}: ${error.message}`);
  }

  return commitExists(sha);
}

/**
 * Count parents of a Git revision.
 * @param {string} ref - Git revision
 * @returns {number} Number of parents
 */
function getParentCount(ref = 'HEAD') {
  const commit = exec(`git cat-file -p ${ref}`);
  return commit.split('\n').filter(line => line.startsWith('parent ')).length;
}

/**
 * Check if a Git revision is a merge commit.
 * @param {string} ref - Git revision
 * @returns {boolean} True when the revision has more than one parent
 */
function isMergeCommit(ref = 'HEAD') {
  return getParentCount(ref) > 1;
}

/**
 * List files changed between two Git revisions.
 * @param {string} fromRef - Base revision
 * @param {string} toRef - Head revision
 * @param {string} description - Human-readable comparison description
 * @returns {string[]|null} Changed file paths, or null when diff fails
 */
let compareBase = '';
let compareHead = '';

function diffChangedFiles(fromRef, toRef, description) {
  console.log(`Comparing ${description}: ${fromRef}..${toRef}`);
  try {
    const output = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', fromRef, toRef, '--'], { encoding: 'utf-8' });
    compareBase = isSha(fromRef) ? fromRef : exec(`git rev-parse ${fromRef}`);
    compareHead = toRef;
    return output.split('\0').filter(Boolean);
  } catch (error) {
    console.error(`Error comparing ${description}: ${error.message}`);
    return null;
  }
}

function diffPullRequestFiles(baseSha, headSha) {
  const mergeBase = exec(`git merge-base ${baseSha} ${headSha}`);
  return mergeBase ? diffChangedFiles(mergeBase, headSha, 'full PR') : null;
}

/**
 * Ask whether a previous PR head already has a successful run of *this*
 * workflow.
 *
 * Issue #2198. The incremental comparison below only looks at the newest push,
 * which is sound if the commits before it were tested. They frequently were
 * not: `release.yml` sets `cancel-in-progress: true` on every branch except
 * `main`, so pushing again while a run is in flight cancels it. Push a code
 * commit, push a docs commit before the first run finishes, and the surviving
 * run skips the code jobs -- the PR head goes green having never compiled the
 * code in it.
 *
 * Every uncertain answer -- no workflow context, no token, an unreachable or
 * unparseable API -- returns false, which widens the comparison to the full PR
 * diff. Running jobs that did not need to run costs runner minutes; skipping
 * jobs that did need to run costs the gate.
 *
 * @param {string} sha - The previous head
 * @param {string} [baseSha] - For PRs, the base that successful runs must have tested against
 * @returns {Promise<boolean>} True only when a successful run is recorded for it
 */
async function previousHeadWasTested(sha, baseSha) {
  const repository = process.env.GITHUB_REPOSITORY;
  // `owner/repo/.github/workflows/release.yml@refs/pull/1/merge`
  const workflowRef = process.env.CI_CALLER_WORKFLOW_REF || process.env.GITHUB_WORKFLOW_REF;
  if (!repository || !workflowRef) {
    // Say which one is missing. The first version of this function returned
    // here silently, and the first CI run that took the branch was
    // indistinguishable from one that had asked the API and been told "no" --
    // a check whose failures look exactly like its successes is the shape of
    // defect this whole issue is about.
    const missing = [!repository && 'GITHUB_REPOSITORY', !workflowRef && 'GITHUB_WORKFLOW_REF'].filter(Boolean).join(' and ');
    console.log(`Not in a workflow run (${missing} unset); not checking whether ${sha} was tested`);
    return false;
  }

  const workflowFile = workflowRef.split('@')[0].split('/').pop();
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!token || !workflowFile) {
    const missing = [!token && 'a token', !workflowFile && `a workflow file name in "${workflowRef}"`].filter(Boolean).join(' and ');
    console.log(`Cannot check whether ${sha} was tested (missing ${missing}); widening the comparison`);
    return false;
  }

  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
  const actionsUrl = `${apiUrl}/repos/${repository}/actions`;
  const endpoint = `${actionsUrl}/workflows/${workflowFile}/runs?head_sha=${sha}&status=success&per_page=${baseSha ? 5 : 1}`;
  const options = {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
    },
    signal: AbortSignal.timeout(10_000),
  };

  try {
    const { response, data: body } = await fetchJsonWithRetry(endpoint, options);
    if (!response.ok) {
      console.log(`Run lookup for ${sha} answered HTTP ${response.status}; widening the comparison`);
      return false;
    }
    const count = Number(body?.total_count);
    // The endpoint, never the token. Without this line a zero count and an
    // unasked question read the same in the log, which cost a round of CI to
    // tell apart.
    console.log(`Successful runs of ${workflowFile} at ${sha}: ${count} (asked ${endpoint})`);
    if (!baseSha) return count > 0;
    if (!Array.isArray(body?.workflow_runs)) return false;
    // The run's pull_requests field reflects the current PR, including refs
    // updated after testing. The detection step name is recorded at execution.
    const stepName = `Detect changes (base: ${baseSha})`;
    const candidates = body.workflow_runs.filter(run => run.event === 'pull_request' && run.head_sha === sha && Number.isSafeInteger(run.id));
    const results = await Promise.allSettled(
      candidates.map(async run => {
        const { response: jobsResponse, data } = await fetchJsonWithRetry(`${actionsUrl}/runs/${run.id}/jobs?filter=latest&per_page=100`, options);
        if (!jobsResponse.ok) return false;
        const { jobs } = data;
        return Array.isArray(jobs) && jobs.some(job => job.conclusion === 'success' && job.steps?.some(step => step.name === stepName && step.conclusion === 'success'));
      })
    );
    return results.some(result => result.status === 'fulfilled' && result.value);
  } catch (error) {
    console.log(`Run lookup for ${sha} failed (${error.message}); widening the comparison`);
    return false;
  }
}

/** True when `ancestor` is reachable from `descendant` (fast-forward history). */
function isAncestor(ancestor, descendant) {
  try {
    execSync(`git merge-base --is-ancestor ${ancestor} ${descendant}`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Whether the run lookups have what they need: a repository, a workflow file and a token. */
function hasWorkflowContext() {
  return Boolean(process.env.GITHUB_REPOSITORY && process.env.GITHUB_WORKFLOW_REF && (process.env.GITHUB_TOKEN || process.env.GH_TOKEN));
}

/**
 * The newest head of `branch` with a successful push run of this workflow that
 * is an ancestor of `afterSha`, or null when none can be verified.
 *
 * Issue #4221. Two direct edits to main failed `lint` and `validate-docs`; the
 * merge pushed right after them compared only HEAD^..HEAD, so the language-sync
 * check never saw README.md and reported green while the translations were
 * still out of date. Diffing from the last green head instead keeps every
 * change that has not yet passed in the range.
 *
 * @param {string} afterSha - The pushed head
 * @returns {Promise<string|null>}
 */
async function lastGreenPushAncestor(afterSha) {
  const branch = process.env.GITHUB_REF_NAME;
  const workflowFile = process.env.GITHUB_WORKFLOW_REF.split('@')[0].split('/').pop();
  if (!branch || !workflowFile) {
    console.log(`Cannot look up the last green head (missing ${!branch ? 'GITHUB_REF_NAME' : 'a workflow file name'})`);
    return null;
  }
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
  const endpoint = `${apiUrl}/repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/${workflowFile}/runs?branch=${encodeURIComponent(branch)}&event=push&status=success&per_page=30`;
  try {
    const { response, data: body } = await fetchJsonWithRetry(endpoint, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${process.env.GITHUB_TOKEN || process.env.GH_TOKEN}`,
        'x-github-api-version': '2022-11-28',
      },
    });
    if (!response.ok) {
      console.log(`Last green head lookup answered HTTP ${response.status} (asked ${endpoint})`);
      return null;
    }
    const runs = body?.workflow_runs;
    for (const run of Array.isArray(runs) ? runs : []) {
      const sha = run?.head_sha;
      if (isSha(sha) && ensureShaAvailable(sha, 'Last green') && isAncestor(sha, afterSha)) {
        console.log(`Last green ${branch} head with a successful ${workflowFile} push run: ${sha} (asked ${endpoint})`);
        return sha;
      }
    }
    console.log(`No successful ${workflowFile} push run on ${branch} is an ancestor of ${afterSha} (asked ${endpoint})`);
    return null;
  } catch (error) {
    console.log(`Last green head lookup failed (${error.message})`);
    return null;
  }
}

/**
 * Files changed by a push, verified the same way as a PR head update.
 *
 * Returns null without workflow context (local runs, tests) or without a
 * usable before SHA (branch creation), so the caller keeps HEAD^..HEAD.
 *
 * @returns {Promise<string[]|null>}
 */
async function getPushChangedFiles() {
  if (!hasWorkflowContext()) return null;
  const beforeSha = process.env.GITHUB_BEFORE_SHA;
  const afterSha = process.env.GITHUB_AFTER_SHA && ensureShaAvailable(process.env.GITHUB_AFTER_SHA, 'After') ? process.env.GITHUB_AFTER_SHA : exec('git rev-parse HEAD');
  if (!ensureShaAvailable(beforeSha, 'Before')) return null;
  const fastForward = isAncestor(beforeSha, afterSha);

  if (fastForward && (await previousHeadWasTested(beforeSha))) {
    return diffChangedFiles(beforeSha, afterSha, 'push range');
  }

  const greenSha = await lastGreenPushAncestor(afterSha);
  if (greenSha) {
    console.log(`Previous head ${beforeSha} has no successful run of this workflow; comparing from the last green head instead`);
    return diffChangedFiles(greenSha, afterSha, 'push range since the last green head');
  }

  // Unverified is not the same as known-untested: keep the push range rather
  // than something narrower.
  if (fastForward) {
    console.log(`Previous head ${beforeSha} is unverified and no green ancestor was found; keeping the push range`);
    return diffChangedFiles(beforeSha, afterSha, 'push range');
  }
  return null;
}

/**
 * Get files changed by the latest PR head update for synchronize events.
 * @returns {Promise<string[]|null>} Changed files, or null when the comparison cannot be built
 */
async function getPullRequestSynchronizeChangedFiles() {
  const beforeSha = process.env.GITHUB_BEFORE_SHA;
  const afterSha = process.env.GITHUB_AFTER_SHA || process.env.GITHUB_HEAD_SHA;
  const baseSha = process.env.GITHUB_BASE_SHA;

  if (ensureShaAvailable(beforeSha, 'Before') && ensureShaAvailable(afterSha, 'After')) {
    if ((process.env.GITHUB_ACTIONS !== 'true' || isSha(baseSha)) && isAncestor(beforeSha, afterSha) && (await previousHeadWasTested(beforeSha, baseSha))) {
      return diffChangedFiles(beforeSha, afterSha, 'PR head update');
    }

    // Issue #2198: comparing against an untested head hides that head's changes.
    // Widen to the whole PR -- but only if the whole PR is actually available.
    if (ensureShaAvailable(baseSha, 'Base')) {
      console.log(`Previous PR head ${beforeSha} has no successful run of this workflow; comparing the full PR instead`);
      return getPullRequestFullChangedFiles();
    }

    // No base to widen to. Returning null here would drop through to the
    // HEAD^..HEAD fallback, which is *narrower* than the range it replaced --
    // a fix for a false negative that manufactures a worse one. Keep the
    // incremental range: unverified is not the same as known-untested.
    if (process.env.GITHUB_ACTIONS === 'true') return getPullRequestFullChangedFiles();
    console.log(`Previous PR head ${beforeSha} is unverified and no base SHA is available; keeping the PR head update range`);
    return diffChangedFiles(beforeSha, afterSha, 'PR head update');
  }

  if (process.env.GITHUB_ACTIONS === 'true') return getPullRequestFullChangedFiles();

  // actions/checkout checks out a synthetic merge commit for pull_request events:
  // HEAD is the merge, HEAD^ is the base branch, and HEAD^2 is the PR head.
  if (isMergeCommit('HEAD') && commitExists('HEAD^2') && commitExists('HEAD^2^')) {
    console.log('Merge commit detected (pull_request synchronize event)');
    return diffChangedFiles('HEAD^2^', 'HEAD^2', 'latest PR head commit');
  }

  const headSha = process.env.GITHUB_HEAD_SHA;
  if (ensureShaAvailable(headSha, 'Head') && commitExists(`${headSha}^`)) {
    return diffChangedFiles(`${headSha}^`, headSha, 'latest PR head commit');
  }

  return null;
}

/**
 * Get the full PR diff for opened/reopened events.
 * @returns {string[]|null} Changed files, or null when the comparison cannot be built
 */
function getPullRequestFullChangedFiles() {
  const baseSha = process.env.GITHUB_BASE_SHA;
  const headSha = process.env.GITHUB_HEAD_SHA;

  if (isMergeCommit('HEAD') && commitExists('HEAD^') && (!headSha || exec('git rev-parse HEAD^2') === headSha)) {
    return diffChangedFiles('HEAD^', 'HEAD', 'full PR merge');
  }

  if (ensureShaAvailable(baseSha, 'Base') && ensureShaAvailable(headSha, 'Head')) {
    return diffPullRequestFiles(baseSha, headSha);
  }

  if (isMergeCommit('HEAD') && commitExists('HEAD^') && commitExists('HEAD^2')) {
    console.log('Merge commit detected (pull_request event)');
    return diffPullRequestFiles('HEAD^', 'HEAD^2');
  }

  return null;
}

/**
 * Write output to GitHub Actions output file
 * @param {string} name - Output name
 * @param {string} value - Output value
 */
function setOutput(name, value) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    appendFileSync(outputFile, `${name}=${value}\n`);
  }
  console.log(`${name}=${value}`);
}

/**
 * Get the list of changed files between two commits
 * @returns {string[]} Array of changed file paths
 */
async function getChangedFiles() {
  const eventName = process.env.GITHUB_EVENT_NAME || 'local';
  const eventAction = process.env.GITHUB_EVENT_ACTION || '';

  // A dispatched check must validate the whole head. Comparing only HEAD^
  // misses earlier commits in a bot draft and can make an untested head green.
  if (eventName === 'workflow_dispatch') {
    console.log('Checks dispatch: validating every tracked file at the head');
    return exec('git ls-files').split('\n').filter(Boolean);
  }

  if (eventName === 'pull_request') {
    if (eventAction === 'synchronize') {
      const synchronizeFiles = await getPullRequestSynchronizeChangedFiles();
      if (synchronizeFiles) {
        return synchronizeFiles;
      }
      console.log('Could not build synchronize diff, falling back to full PR diff');
    }

    const fullPrFiles = getPullRequestFullChangedFiles();
    if (fullPrFiles) {
      return fullPrFiles;
    }
    if (process.env.GITHUB_ACTIONS === 'true') {
      console.log('Could not establish the PR range, checking all tracked files.');
      return execFileSync('git', ['ls-files', '-z'], { encoding: 'utf-8' }).split('\0').filter(Boolean);
    }
  }

  if (eventName === 'push') {
    const pushFiles = await getPushChangedFiles();
    if (pushFiles) {
      return pushFiles;
    }
  }

  // For push events or fallback
  console.log('Comparing HEAD^ to HEAD');
  try {
    const output = exec('git diff --name-only HEAD^ HEAD');
    return output ? output.split('\n').filter(Boolean) : [];
  } catch {
    // If HEAD^ doesn't exist (first commit), list all files in HEAD
    console.log('HEAD^ not available, listing all files in HEAD');
    const output = exec('git ls-tree --name-only -r HEAD');
    return output ? output.split('\n').filter(Boolean) : [];
  }
}

function isPlaceholderFile(file) {
  if (!/(?:^|\/)\.gitkeep$/.test(file) || !compareBase || !compareHead) return false;
  try {
    return [compareBase, compareHead].every(ref => {
      const entry = execFileSync('git', ['--literal-pathspecs', 'ls-tree', '-z', ref, '--', file], { encoding: 'utf-8' });
      if (!entry) return true;
      const match = /^100644 blob ([0-9a-f]+)\t/.exec(entry);
      if (!match) return false;
      const blob = match[1];
      const size = Number(execFileSync('git', ['cat-file', '-s', blob], { encoding: 'utf-8' }));
      if (size > 1024) return false;
      const content = execFileSync('git', ['cat-file', 'blob', blob], { encoding: 'utf-8' }).trimEnd();
      return content.split('\n').every(line => line === '' || /^# (?:\.gitkeep file auto-generated at \S+ for PR creation at branch \S+ for issue https:\/\/github\.com\/\S+\/issues\/\d+|Updated: \d{4}-\d{2}-\d{2}T[\d:.]+Z)$/.test(line));
    });
  } catch {
    return false;
  }
}

/**
 * Check if a file path matches any pattern
 * @param {string} filePath - The file path to check
 * @param {RegExp} pattern - The pattern to match
 * @returns {boolean} True if the file matches the pattern
 */
function matchesPattern(filePath, pattern) {
  return pattern.test(filePath);
}

/**
 * Check if a file should be excluded from code changes detection.
 *
 * This function handles known non-code directories and file types.
 * Files that don't match any exclusion rule here are further checked
 * against codePattern — only files matching that positive pattern
 * are reported as code changes. This means unknown file types (like
 * .gitkeep, .txt, etc.) are naturally excluded without needing
 * explicit exclusion rules. See issue #1528.
 *
 * @param {string} filePath - The file path to check
 * @returns {boolean} True if the file should be excluded
 */
function isExcludedFromCodeChanges(filePath) {
  // Exclude markdown files in any folder
  if (filePath.endsWith('.md')) {
    return true;
  }

  // Exclude specific folders from code changes
  const excludedFolders = ['.changeset/', 'data/', 'docs/', 'experiments/', 'dev/log/'];

  for (const folder of excludedFolders) {
    if (filePath.startsWith(folder)) {
      return true;
    }
  }

  return false;
}

// Execution checks also depend on shell smoke tests. Image inputs have their own filter.
export const codePattern = /\.(mjs|cjs|js|json|yml|yaml)$|^\.github\/(workflows|actions)\/|^scripts\/(?:test-[^/]+|memory-check-smoke-test|verify-log-file-contents|check-bot-state-with-link-cli)\.sh$/;

// Lockfiles that decide which package manager tooling shells out to. Kept in
// sync with LOCKFILE_AGENTS in scripts/check-package-manager.lib.mjs (issue #2198).
const PACKAGE_MANIFEST_PATTERN = /^(package-lock\.json|npm-shrinkwrap\.json|bun\.lock|bun\.lockb|deno\.lock|nub\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|aube-lock\.yaml|aube-workspace\.yaml)$/;

/** Native source/build/probe updates invalidate installed-image evidence too. */
export function isNativeCodexBuildInput(file) {
  if (file === 'experiments/issue-4159/probe-native-code-mode.mjs') return true;
  return /^(scripts\/(build-native-codex\.py|verify-native-codex-publish\.mjs|native-codex-packages\.mjs|check-npm-tarball-size\.mjs)|experiments\/issue-3785\/(native-codex\/.+|test_native_codex_build\.py|probe-cargo-executable-hardlink\.py|probe_native_codex_(preparation|package)\.py|probe-packaged-native-codex\.mjs|probe-codex-native-[^/]+\.(mjs|py)|native_(process_group|network_fixture)\.py|native-request-proxy\.mjs))$/u.test(file);
}

/**
 * Main function to detect changes
 */
async function detectChanges() {
  console.log('Detecting file changes for CI/CD...\n');

  const allChangedFiles = await getChangedFiles();
  console.log('Changed files:');
  if (allChangedFiles.length === 0) {
    console.log('  (none)');
  } else {
    allChangedFiles.forEach(file => console.log(`  ${file}`));
  }
  console.log('');

  const changedFiles = allChangedFiles.filter(file => !isPlaceholderFile(file));
  const runChecks = process.env.GITHUB_EVENT_NAME !== 'pull_request' || changedFiles.length > 0;
  setOutput('run-checks', String(runChecks));
  if (!runChecks) console.log('::notice::Skipping checks because the detected pull request range changes no files other than .gitkeep placeholders.');

  // Keep the mjs output name for callers. All three Node extensions share the gates.
  const mjsChanged = changedFiles.some(file => /\.[cm]?js$/u.test(file));
  setOutput('mjs', mjsChanged ? 'true' : 'false');

  // Detect package.json / lockfile changes.
  // Issue #2198: a lockfile is a manifest change too. A stray `bun.lock` at the
  // root silently redirected `changeset version` to a package manager the
  // runner does not have, and because only `package.json` counted here, the
  // lint job — which is where the package-manager guard runs — was skipped.
  const packageChanged = changedFiles.some(file => file === 'package.json' || PACKAGE_MANIFEST_PATTERN.test(file));
  setOutput('package', packageChanged ? 'true' : 'false');

  // Detect documentation changes (any .md file)
  const docsChanged = changedFiles.some(file => file.endsWith('.md'));
  setOutput('docs', docsChanged ? 'true' : 'false');

  // Smoke tests invoked from scripts/test-*.sh are CI inputs even under experiments/.
  const executionProbes = new Set(['experiments/issue-1193-hive.mjs', 'experiments/issue-1193-sidecars.sh', 'experiments/issue-2530-pause-resume.mjs', 'experiments/issue-4200-docker-git-config.mjs', 'experiments/issue-4271/start-command-list.mjs', 'experiments/issue-4289/start-command-terminal-evidence.mjs', 'experiments/issue-4311-local-deploy.sh', 'src/hive-manager/task/apply-start-command-fixes.sh']);
  const workflowChanged = changedFiles.some(file => executionProbes.has(file) || file.startsWith('.github/workflows/') || file.startsWith('.github/actions/') || /^scripts\/check-(?:mjs-syntax|file-line-limits)\.sh$/u.test(file));
  setOutput('workflow', workflowChanged ? 'true' : 'false');

  // PR builds install this branch's package. Changes to installed source or
  // verification scripts therefore invalidate image evidence even when the
  // Dockerfile is unchanged. An incremental source-only update must not skip
  // the stock/runtime and both-daemon mount gates (issue #3785). Helpers the
  // gates mount into the image under test count too: the capability lifecycle
  // verifier and its libraries, and the mounted native runtime (issue #4029).
  const dockerPattern = /^(Dockerfile|Dockerfile\.dind|Dockerfile\.e2e|Dockerfile\.formal-ai|coolify\/(Dockerfile|start\.sh)|\.dockerignore|src\/.+|scripts\/(dind\/.+|docker-[^/]+|verify-(docker|dind|mounted|capability)[^/]+|capability-lifecycle-[^/]+|mounted-[^/]+|check-docker-[^/]+|install-image-[^/]+|image-agentic-cli\.sh|detect-code-changes\.mjs))$/;
  const dockerChanged = packageChanged || changedFiles.some(file => dockerPattern.test(file) || isNativeCodexBuildInput(file) || ['experiments/issue-3785/probe-formal-ai-codex-auth.mjs', 'experiments/issue-4248/stock-codex.mjs', 'experiments/issue-4271/opencode-native.mjs', 'experiments/issue-4271/start-command-list.mjs', 'experiments/issue-4311-local-deploy.sh'].includes(file));
  setOutput('docker', dockerChanged ? 'true' : 'false');

  // Detect helm chart changes
  const helmChanged = changedFiles.some(file => file.startsWith('helm/'));
  setOutput('helm', helmChanged ? 'true' : 'false');
  // Issue #4221: validate-docs diffs the same range, so a widened push range
  // also reaches the language-sync check.
  setOutput('compare-base', compareBase);

  // Detect code changes using positive matching (issue #1528):
  // 1. First exclude known non-code directories/types (docs, changesets, experiments, data, markdown)
  // 2. Then positively match against known code file patterns
  // This ensures unknown file types (like .gitkeep) are naturally excluded
  // without needing explicit exclusion rules for each one.
  const nonExcludedFiles = changedFiles.filter(file => !isExcludedFromCodeChanges(file));

  const codeChangedFiles = nonExcludedFiles.filter(file => codePattern.test(file) || /(?:^|\/)\.gitkeep$/.test(file));

  console.log('\nFiles considered as code changes:');
  if (codeChangedFiles.length === 0) {
    console.log('  (none)');
  } else {
    codeChangedFiles.forEach(file => console.log(`  ${file}`));
  }

  // Log files that were changed but not considered code (for debugging)
  const nonCodeFiles = changedFiles.filter(file => !codeChangedFiles.includes(file));
  if (nonCodeFiles.length > 0) {
    console.log('\nFiles NOT considered as code changes:');
    nonCodeFiles.forEach(file => console.log(`  ${file}`));
  }
  console.log('');

  const codeChanged = codeChangedFiles.length > 0;
  setOutput('code', codeChanged ? 'true' : 'false');

  console.log('\nChange detection completed.');
}

// Export functions for testing (Issues #1528, #1665)
export { getChangedFiles, isExcludedFromCodeChanges, isMergeCommit, matchesPattern };

// Run the detection when executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
  await detectChanges();
}
