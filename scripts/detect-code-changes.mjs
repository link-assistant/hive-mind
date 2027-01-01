#!/usr/bin/env node
import { ciProbes } from './lib/ci-probes.mjs';
import { previousHeadWasTested, lastGreenPushAncestor } from '../src/lib/github/automation/changes.mjs';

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
import { execSyncWithRetry } from '../src/lib/github/operation-retry-sync.mjs'; // Issue #3552: fetches retry transient faults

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
    execSync(`git cat-file -e ${ref}^{commit}`, { stdio: 'ignore', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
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

  // The reusable PR job has both parents of GitHub's merge commit. Widen
  // to that diff instead of undoing the bounded checkout for a long push.
  if (process.env.GITHUB_EVENT_NAME === 'pull_request' && process.env.GITHUB_ACTIONS === 'true' && exec('git rev-parse --is-shallow-repository') === 'true') {
    console.log(`${label} commit ${sha} outside shallow checkout; comparing the full PR instead`);
    return false;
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

  const greenSha = await lastGreenPushAncestor(afterSha, (sha, head) => isSha(sha) && ensureShaAvailable(sha, 'Last green') && isAncestor(sha, head));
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
// sync with LOCKFILE_AGENTS in scripts/lib/check-package-manager.mjs (issue #2198).
const PACKAGE_MANIFEST_PATTERN = /^(package-lock\.json|npm-shrinkwrap\.json|bun\.lock|bun\.lockb|deno\.lock|nub\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|aube-lock\.yaml|aube-workspace\.yaml)$/;

/** Upstream probe updates invalidate installed-image evidence too. */
export function isAgentProbe(file) {
  if (file === 'experiments/issue-4159/probe-native-code-mode.mjs') return true;
  return file === 'scripts/check-npm-tarball-size.mjs' || file.startsWith('experiments/issue-3785/probe-codex-native-');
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
  const workflowChanged = changedFiles.some(file => file === 'scripts/lib/ci-probes.mjs' || ciProbes.has(file) || file.startsWith('.github/workflows/') || file.startsWith('.github/actions/') || /^docs\/case-studies\/issue-4461\/[^/]+\.json$/u.test(file) || /^scripts\/(?:check-(?:mjs-syntax|file-line-limits|pipeline-status|network-recovery)|verify-controller-handover)\.sh$/u.test(file) || file === 'src/hive-manager/task/apply-start-command-fixes.sh');
  setOutput('workflow', workflowChanged ? 'true' : 'false');

  // PR builds install this branch's package. Changes to installed source or
  // verification scripts therefore invalidate image evidence even when the
  // Dockerfile is unchanged. An incremental source-only update must not skip
  // the stock/runtime and both-daemon mount gates (issue #3785). Helpers the
  // gates mount into the image under test count too: the capability lifecycle
  // verifier and its libraries, and the mounted native runtime (issue #4029).
  const dockerPattern = /^(Dockerfile|Dockerfile\.dind|Dockerfile\.e2e|Dockerfile\.formal-ai|coolify\/(Dockerfile|start\.sh)|\.dockerignore|src\/.+|scripts\/(dind\/.+|lib\/(capability-lifecycle-|mounted-)[^/]+|docker-[^/]+|verify-(docker|dind|mounted|capability)[^/]+|capability-lifecycle-[^/]+|mounted-[^/]+|check-docker-[^/]+|install-image-[^/]+|image-agentic-cli\.sh|detect-code-changes\.mjs))$/;
  const handoverProbe = file => ['experiments/issue-4468-bridge.mjs', 'experiments/issue-4468-settlement.mjs', 'tests/helpers/issue-4468-certificates.mjs'].includes(file);
  const dockerChanged = packageChanged || changedFiles.some(file => file === 'scripts/lib/ci-probes.mjs' || dockerPattern.test(file) || handoverProbe(file) || isAgentProbe(file) || /^(?:scripts\/verify-controller-handover\.sh|experiments\/issue-4452-(?:container|handover|launch|ssh)\.mjs)$/u.test(file) || ['experiments/issue-3785/probe-formal-ai-codex-auth.mjs', 'experiments/issue-4248/stock-codex.mjs', 'experiments/issue-4271/opencode-native.mjs', 'experiments/issue-4271/start-command-list.mjs', 'experiments/issue-4311-local-deploy.sh'].includes(file));
  setOutput('docker', dockerChanged ? 'true' : 'false');
  const handover = /^(?:experiments\/issue-4452-(?:container|handover|launch|ssh)\.mjs|scripts\/(?:verify-controller-handover\.sh|docker-pr-verify-mount-backing\.mjs)|src\/(?:pressure\/|recovery\/|host-metrics(?:\/|\.mjs$)|codex-state\/|hive-manager\/maintenance\/|lib\/(?:docker\/isolation\/|sessions\/|telegram\/state\/)))/u;
  setOutput('handover', String(changedFiles.some(file => handoverProbe(file) || file === 'src/lib/auth/shared-auth-refresh-lock.mjs' || handover.test(file))));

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
