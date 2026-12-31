#!/usr/bin/env node

// Issue #1834 (PR #1835 feedback): "On all critical errors we auto commit uncommitted changes by
// default." When the tool hits a critical error and has to discard/restart a session (e.g. the
// corrupted extended-thinking-block 400, anthropics/claude-code#63147), any work the agent already
// made on disk would otherwise be silently lost when the session context is reset.
//
// Issue #2315: that commit went into the PR branch with `git add -A`, so kotlinc's `Main.jar` and
// a garbage `Main.java` became part of the reviewable diff. The commit is built in a private index
// instead, and known build directories and AI tool state are never committed.
//
// Issue #4252: #2315 also moved the commit to a separate `recovery/<branch>` branch, which nobody
// continued from: recovery runs opened new PRs and the work looked lost. The commit now goes
// directly to the pull request branch (pushed without force) and `recovery/<branch>` is only a
// fallback when that is impossible (detached HEAD, merge/rebase in progress, push rejected by
// branch protection or permissions) or when explicitly requested with
// `--auto-commit-to-recovery-branch` / HIVE_MIND_AUTO_COMMIT_TO_RECOVERY_BRANCH=true.
//
// It is intentionally dependency-light (receives `$` and `log`) and NEVER throws: a failure to
// preserve must not mask the original critical error or break the recovery flow.

import { inspectSubmodules } from './submodules.mjs';
import { tmpdir } from 'node:os';
import { completeGitOutput, gitObjectId, gitOutput } from './verified-output.mjs';
import { lstat, mkdtemp, rm, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { networkFailure } from '../network/policy.mjs';
import { isAiToolScratchFile } from '../agents/ai-tool-scratch.mjs';
import { isRecoveryWorkspaceBlocked } from '../../recovery/workspace.mjs';
import { isGitHubRetryWrapped, retryGitHubOperation } from '../github/operation-retry.mjs';
import { reportError } from '../telemetry/sentry.mjs';

/** Directories that hold build output in the ecosystems Hive Mind works on. */
export const BUILD_OUTPUT_DIR_PATTERN = /(^|\/)(target|build|out|bin|obj|dist|node_modules|__pycache__|\.gradle|\.venv|venv|\.next|coverage)\//;

/** The branch that receives the preserved work of `branchName`. */
export const recoveryBranchFor = branchName => `recovery/${branchName || 'detached-head'}`;

async function skippedReason(tempDir, path, github) {
  if (isAiToolScratchFile(path)) return 'AI tool state';
  const build = BUILD_OUTPUT_DIR_PATTERN.exec(path);
  if (build) return 'in build output dir ' + build[2] + '/';
  try {
    const file = await lstat(join(tempDir, path));
    if (file.isDirectory()) return 'nested repository';
    if (!file.isFile() && !file.isSymbolicLink()) return 'special file';
    if (github && file.size > 100 * 1024 ** 2) return 'over GitHub’s 100 MB file limit (' + file.size + ' bytes)';
  } catch {
    return 'file unavailable';
  }
  return null;
}

/**
 * Split untracked paths into those worth preserving and build output or AI
 * tool state (`.formal-ai/`, Formal AI's `data/cache/derivations/`), which is
 * not the user's work: recovery branches holding only derivations were pushed
 * on every failed Formal AI draft.
 *
 * @param {string} tempDir
 * @param {string[]} paths - `git ls-files --others --exclude-standard -z` output
 * @returns {Promise<{keep: string[], skipped: string[]}>}
 */
export const classifyUntrackedFiles = async (tempDir, paths, { github = true } = {}) => {
  const keep = [];
  const skipped = [];
  const exclusions = [];
  for (const path of paths) {
    const reason = await skippedReason(tempDir, path, github);
    if (reason) {
      skipped.push(path);
      exclusions.push({ path, reason });
    } else keep.push(path);
  }
  return { keep, skipped, exclusions };
};

const describeSkipped = ({ skipped: paths, exclusions }) => {
  if (exclusions?.some(item => item.reason !== 'AI tool state' && !item.reason.startsWith('in build output'))) return exclusions.map(item => item.path + ' — ' + item.reason).join(', ');
  const toolState = paths.filter(isAiToolScratchFile).length;
  if (toolState === paths.length) return 'AI tool state';
  return toolState ? 'build output and AI tool state' : 'build output';
};

const skippedNote = preserved => (preserved?.skipped?.length ? ` The remaining uncommitted files were ${describeSkipped(preserved)} (${preserved.skipped.join(', ')}) and were not committed.` : '');

const countFiles = files => (files?.length ? ` (${files.length} file${files.length === 1 ? '' : 's'}: ${files.slice(0, 10).join(', ')}${files.length > 10 ? ', …' : ''})` : '');

/**
 * Issue #4252: opt-in switch that restores the #2315 behaviour of preserving
 * failed work on a separate `recovery/<branch>` branch instead of the pull
 * request branch. Off by default; `--auto-commit-to-recovery-branch` sets it.
 */
/** Upper bound for the whole auto-commit (staging, commit and pushes). */
export const CRITICAL_ERROR_COMMIT_TIMEOUT_MS = 5 * 60 * 1000;

export const RECOVERY_BRANCH_ENV = 'HIVE_MIND_AUTO_COMMIT_TO_RECOVERY_BRANCH';
export const recoveryBranchRequested = (env = process.env) => /^(1|true|yes|on)$/i.test(String(env[RECOVERY_BRANCH_ENV] || '').trim());

/**
 * One line for a failure comment: where the preserved work is and how to drop it.
 *
 * @param {{committed: boolean, pushed: boolean, unpushedCommits?: string[], unverifiedHead?: string, target?: 'pull-request-branch'|'recovery-branch', branch?: string, recoveryBranch?: string, fallbackReason?: string, commit?: string, preserved?: string[], skipped?: string[]}|null} preserved
 * @returns {string}
 */
export const describePreservedWork = preserved => {
  if (preserved?.blockedModules?.length) return 'Parent push withheld. Verify local recovery branches and upstream PRs for submodules ' + preserved.blockedModules.join(', ') + '. ' + describePreservedWork({ ...preserved, blockedModules: [] });
  if (!preserved || preserved.unavailable) return 'Working tree unavailable or incomplete. Recovery was skipped.';
  if (preserved.pushUnconfirmed) return `Work retained locally as ${preserved.commit}. Verify the remote ref for ${preserved.recoveryBranch || preserved.branch} before another push.`;
  const commits = preserved?.unpushedCommits || [];
  if (commits.length || preserved?.unverifiedHead) {
    const destination = preserved.recoveryBranch || preserved.branch;
    const where = preserved.pushed ? `pushed to \`${destination}\`` : preserved.recoveryBranch ? `kept locally on \`${destination}\` (not pushed)` : 'still local (not pushed)';
    const evidence = commits.length ? `${commits.length} previously unpushed commit${commits.length === 1 ? '' : 's'} (${commits.join(', ')})` : `Local HEAD ${preserved.unverifiedHead}`;
    const warning = preserved.unverifiedHead ? (commits.length ? 'The remote branch could not be verified. Based on cached history, ' : 'The remote branch could not be verified. ') : '';
    const snapshot = preserved.committed ? ` Uncommitted changes${countFiles(preserved.preserved)} were included as ${preserved.commit}.` : '';
    return `${warning}${evidence} — ${where}.${snapshot}${skippedNote(preserved)}`;
  }
  if (!preserved?.committed) {
    return preserved?.skipped?.length ? `The uncommitted files were ${describeSkipped(preserved)} (${preserved.skipped.join(', ')}) and were not preserved.` : 'There were no uncommitted changes left to preserve.';
  }
  const short = preserved.commit.slice(0, 8);
  if (preserved.target === 'pull-request-branch') {
    const where = preserved.pushed ? `committed and pushed to this pull request's branch \`${preserved.branch}\` as ${short}` : `committed to this pull request's branch \`${preserved.branch}\` as ${short} (not pushed - see the log)`;
    const undo = preserved.pushed ? ` If that work is not wanted, revert it with \`git revert ${short}\`.` : '';
    return `The uncommitted changes${countFiles(preserved.preserved)} were ${where}.${undo}${skippedNote(preserved)}`;
  }
  const why = preserved.fallbackReason === 'requested' ? ' as requested (`--auto-commit-to-recovery-branch`)' : preserved.fallbackReason ? ` because they could not be committed to the pull request branch (${preserved.fallbackReason})` : '';
  const where = preserved.pushed ? `pushed to the branch \`${preserved.recoveryBranch}\` (commit ${short})` : `committed locally as \`${preserved.recoveryBranch}\` (push failed - see the log)`;
  const apply = preserved.pushed && /^[a-f\d]{7,64}$/i.test(preserved.commit) && /^[a-z\d_./-]+$/i.test(preserved.recoveryBranch) ? ` To apply it from the pull request branch, run \`git fetch origin refs/heads/${preserved.recoveryBranch} && git cherry-pick ${preserved.commit}\`.` : '';
  const drop = preserved.pushed ? ` To drop it: \`git push origin --delete ${preserved.recoveryBranch}\`.` : '';
  return `The uncommitted changes were preserved outside this pull request${why}: ${where}; the pull request branch was not changed.${apply}${drop}${skippedNote(preserved)}`;
};

export const preservationNote = preserved => (preserved?.blockedModules?.length || preserved?.unavailable || preserved?.committed || preserved?.unpushedCommits?.length || preserved?.unverifiedHead ? describePreservedWork(preserved) : null);

// The `To <remote URL>` line of git push output may embed credentials; it never goes into a comment.
const output = result =>
  `${result?.stderr?.toString() || ''}\n${result?.stdout?.toString() || ''}`
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !/^To\s/.test(line) && !/failed to push some refs/.test(line) && !/:\/\/[^\s/]*@/.test(line))
    .slice(0, 3)
    .join(' ')
    .slice(0, 300);

/**
 * Why the snapshot cannot become the next commit of `branchName` (issue #4252),
 * or `null` when it can. Only states where a fast-forward of the checked-out
 * branch would be wrong or impossible fall back to `recovery/<branch>`.
 */
const directCommitBlocker = async ({ git, tempDir, branchName }) => {
  if (!branchName) return 'the pull request branch is unknown';
  const identity = await git`git symbolic-ref --short -q HEAD`;
  if (identity.code !== 1 && !completeGitOutput(identity)) return 'branch identity unavailable';
  const current = identity.code === 1 ? '' : identity.stdout.toString().trim();
  if (!current) return 'HEAD is detached';
  if (current !== branchName) return `\`${current}\` is checked out instead of \`${branchName}\``;
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
    const markerPath = gitOutput(await git`git rev-parse --git-path ${marker}`, 'operation marker').trim();
    if (!markerPath) return 'operation marker unavailable';
    try {
      await stat(isAbsolute(markerPath) ? markerPath : join(tempDir, markerPath));
      return `a git operation is in progress (${marker})`;
    } catch (error) {
      if (error.code !== 'ENOENT') return 'operation marker unreadable';
    }
  }
  return null;
};

// Keep snapshot creation independent of publishing. Even if staging fails or all
// files are filtered, HEAD may already contain the entire solution (#4372).
const snapshotChanges = async ({ git, tempDir, branchName, head, log, reason, useRecoveryBranch, statusOutput, pointers }) => {
  let indexDir;
  try {
    await log(`💾 Failure (${reason}) — auto-committing uncommitted changes${useRecoveryBranch ? ` on ${recoveryBranchFor(branchName)} (requested)` : branchName ? ` to the pull request branch ${branchName}` : ''}...`);
    for (const line of statusOutput.split('\n')) await log(`   ${line}`, { verbose: true });

    // Untracked files plus files only added to the real index: neither is in
    // HEAD, so `git add -u` on the private index would not see them.
    const untrackedResult = await git`git ls-files --others --exclude-standard -z`;
    const stagedNewResult = await git`git diff --cached --name-only --diff-filter=A -z`;
    const candidates = [...new Set([untrackedResult, stagedNewResult].flatMap(result => gitOutput(result, 'snapshot inventory').split('\0')).filter(Boolean))];
    const origin = await git`git remote get-url --push origin`;
    const github = /(?:^|[/@])github\.com[:/]/i.test(origin.stdout?.toString() || '');
    const { keep, skipped, exclusions } = await classifyUntrackedFiles(tempDir, candidates, { github });
    for (const item of exclusions) await log('   ⏭️ Not committed ' + item.path + ' — ' + item.reason);

    indexDir = await mkdtemp(join(tmpdir(), 'hive-recovery-'));
    const indexFile = join(indexDir, 'index');
    const steps = [() => git`GIT_INDEX_FILE=${indexFile} git read-tree HEAD`, () => git`GIT_INDEX_FILE=${indexFile} git add -u`, ...keep.map(path => () => git`GIT_INDEX_FILE=${indexFile} git --literal-pathspecs add -- ${path}`)];
    for (const [path, sha] of pointers) steps.push(() => git`GIT_INDEX_FILE=${indexFile} git update-index --add --cacheinfo ${'160000,' + sha + ',' + path}`);
    for (const step of steps) {
      const result = await step();
      if (result.code !== 0) {
        await log(`⚠️ Could not stage uncommitted changes: ${output(result)}`, { level: 'warning' });
        return { skipped, exclusions, unavailable: true };
      }
    }
    const tree = gitObjectId(await git`GIT_INDEX_FILE=${indexFile} git write-tree`, 'snapshot tree');
    const headTree = gitObjectId(await git`git rev-parse HEAD^{tree}`, 'original tree');
    if (tree === headTree) {
      await log('   ℹ️ No eligible changes to commit.');
      return { skipped, exclusions };
    }
    const subject = `🛟 Auto-commit uncommitted work on failure (${reason})`.replace(/\s+/g, ' ');
    const commitSubject = subject.length > 120 ? `${subject.slice(0, 117)}...` : subject;
    const body = `Reason: ${reason}\n\nHive Mind created a snapshot of eligible uncommitted files when the run stopped (issue #4252).`;
    const commitResult = await git`git commit-tree ${tree} -p ${head} -m ${commitSubject} -m ${body}`;
    if (!completeGitOutput(commitResult)) {
      await log(`⚠️ Could not commit uncommitted changes: ${output(commitResult)}`, { level: 'warning' });
      return { skipped, exclusions, unavailable: true };
    }
    const commit = gitObjectId(commitResult, 'snapshot commit');
    const preserved = gitOutput(await git`git diff-tree -r --name-only ${head} ${tree}`, 'snapshot paths')
      .split('\n')
      .filter(Boolean);

    return { commit, preserved, skipped, exclusions };
  } finally {
    if (indexDir) await rm(indexDir, { recursive: true, force: true }).catch(() => log('Could not remove the private snapshot index.', { level: 'warning' }));
  }
};

// Refresh only the PR ref. A stale origin/<branch> can hide local commits or
// incorrectly claim that an already published commit still needs a push.
const inspectHistory = async ({ git, remoteGit, network, branchName, head, push, log }) => {
  if (!branchName || !head) return {};
  const tracking = `refs/remotes/origin/${branchName}`;
  const refspec = `+refs/heads/${branchName}:${tracking}`;
  const fetched = push && (await network(() => remoteGit`git fetch --no-tags --no-write-fetch-head origin ${refspec}`));
  const verified = fetched?.code === 0;
  if (push && !verified) await log(`⚠️ Could not refresh origin/${branchName}. Checking cached history for ${head}. ${output(fetched)}`, { level: 'warning' });
  const result = await git`git rev-list --reverse ${`${tracking}..${head}`}`;
  const unpushedCommits = completeGitOutput(result) ? result.stdout.toString().trim().split('\n').filter(Boolean) : [];
  if ((push && !verified) || !completeGitOutput(result)) return { unpushedCommits, unverifiedHead: head };
  return { unpushedCommits };
};

/**
 * Preserve (and optionally push) local commits and uncommitted changes in a working tree
 * when a run fails: critical errors, tool exits (OOM/SIGKILL), budget
 * exhaustion and no-progress stops.
 *
 * Issue #4252: the work is committed directly to the pull request branch - the
 * branch the next run (or a human) continues - and pushed there without force.
 * Only when that is impossible (detached HEAD, another branch checked out, a
 * merge/rebase in progress, the push is rejected by branch protection or
 * permissions, or the ref cannot be moved) or when explicitly requested via
 * `--auto-commit-to-recovery-branch` / HIVE_MIND_AUTO_COMMIT_TO_RECOVERY_BRANCH
 * does it fall back to the #2315 `recovery/<branch>` branch.
 *
 * Either way the commit is built in a private index from tracked changes and
 * untracked files outside build output and AI tool state
 * (#2315, #3248); the working tree is never modified.
 *
 * @param {object} params
 * @param {string} params.tempDir - Working tree (git clone) to inspect.
 * @param {string} [params.branchName] - The pull request branch.
 * @param {Function} params.$ - command-stream tagged-template executor.
 * @param {Function} params.log - async logger.
 * @param {string} [params.reason] - Short human-readable reason, recorded in the commit message.
 * @param {boolean} [params.push=true] - Whether to push the commit.
 * @param {boolean} [params.useRecoveryBranch] - Preserve on `recovery/<branch>` instead (default: HIVE_MIND_AUTO_COMMIT_TO_RECOVERY_BRANCH, false).
 * @returns {Promise<{committed: boolean, pushed: boolean, unpushedCommits?: string[], unverifiedHead?: string, target?: 'pull-request-branch'|'recovery-branch', branch?: string, recoveryBranch?: string, fallbackReason?: string, commit?: string, preserved?: string[], skipped?: string[]}>}
 */
export const commitUncommittedChangesOnCriticalError = async params => {
  let logFailed = false;
  const log = async (...args) => {
    try {
      await params.log?.(...args);
    } catch {
      logFailed = true;
    }
  };
  try {
    const result = await preserveWorkspace({ ...params, log });
    return logFailed ? { ...result, logFailed } : result;
  } catch {
    await log('Could not start Git recovery. Retain the workspace for inspection.', { level: 'warning' });
    return { committed: false, pushed: false, unavailable: true, logFailed };
  }
};

const preserveWorkspace = async ({ tempDir, branchName, $, log, reason = 'critical error', push = true, depth = 0, useRecoveryBranch = recoveryBranchRequested() }) => {
  if (!tempDir || typeof $ !== 'function' || isRecoveryWorkspaceBlocked(tempDir)) {
    return { committed: false, pushed: false, unavailable: true };
  }
  const git = $({ cwd: tempDir, mirror: false, signal: AbortSignal.timeout(CRITICAL_ERROR_COMMIT_TIMEOUT_MS) });
  // Leave time for local history inspection and ref updates after a stalled transfer.
  const signal = AbortSignal.timeout(CRITICAL_ERROR_COMMIT_TIMEOUT_MS - 30000);
  const remoteGit = $({ cwd: tempDir, mirror: false, signal });
  // A thrown transport failure must take the same fallback as a rejected push.
  const network = async (run, write = false) => {
    try {
      // Recovery can run before the solver has loaded its retry wrapper and configuration.
      return await (isGitHubRetryWrapped(remoteGit) ? run() : retryGitHubOperation(run, { noun: 'git', label: 'Work preservation', write, log, signal }));
    } catch (error) {
      return { code: 1, stderr: error.message };
    }
  };
  // Keep the local commit reachable while a lost acknowledgement is
  // reconciled. Never roll it back or force an alternate ref on a timeout.
  const publish = async (commit, branch, send, canCreate = false) => {
    const ref = 'refs/heads/' + branch;
    const read = () => network(() => remoteGit`git ls-remote --refs origin ${ref}`);
    const guarded = retry => network(() => send(retry), true);
    const tracking = !canCreate && !history.unverifiedHead && (await git`git rev-parse --verify ${'refs/remotes/origin/' + branch}`);
    const expected = completeGitOutput(tracking) ? tracking.stdout.toString().trim() : null;
    return verifyPreservationPush({ commit, ref, read, send: guarded, canCreate, expected });
  };
  let history = {};
  try {
    // Git searches ancestors by default. Never snapshot or push a parent
    // checkout when the intended clone is absent, incomplete or unborn.
    const prefix = await git`git rev-parse --show-prefix`;
    const headResult = await git`git rev-parse --verify HEAD^{commit}`;
    if (!completeGitOutput(prefix) || prefix.stdout.toString().trim() || !completeGitOutput(headResult)) {
      const unavailable = { committed: false, pushed: false, unavailable: true };
      await log(describePreservedWork(unavailable), { level: 'warning' });
      return unavailable;
    }
    const head = gitObjectId(headResult, 'initial HEAD');
    const pointers = new Map();
    const blockedModules = [];
    const modules = await inspectSubmodules({ tempDir, $, depth, verify: push });
    for (const module of modules) {
      if (module.missing) {
        blockedModules.push(module.path);
        continue;
      }
      if (!module.changes.length && module.head === module.base && !module.commits.length && (!push || module.published)) continue;
      await log('Submodule ' + module.path + ' — ' + module.changes.length + ' changes, ' + module.commits.length + ' local commits');
      const saved = await commitUncommittedChangesOnCriticalError({ tempDir: module.dir, $, log, reason, branchName, push: push && module.trusted, useRecoveryBranch: true, depth: depth + 1 });
      if (saved.commit) pointers.set(module.path, saved.commit);
      if (!saved.pushed || !saved.commit || saved.exclusions?.length || (module.changes.length && !saved.committed)) blockedModules.push(module.path, ...(saved.blockedModules || []).map(child => module.path + '/' + child));
    }
    if (blockedModules.length) {
      await log('Parent push withheld. Check recovery branches and missing upstream submodule PRs for ' + blockedModules.join(', '), { level: 'warning' });
      push = false;
      useRecoveryBranch = true;
    }
    const statusResult = await git`git status --porcelain --untracked-files=all`;
    if (!completeGitOutput(statusResult)) {
      await log(`⚠️ Could not inspect working tree: ${output(statusResult)}`, { level: 'warning' });
      return { committed: false, pushed: false, unavailable: true };
    }
    const statusOutput = statusResult.stdout.toString().trimEnd();
    history = { unverifiedHead: head };
    const snapshot = statusResult.code === 0 && (statusOutput || pointers.size) ? await snapshotChanges({ git, tempDir, branchName, head, log, reason, useRecoveryBranch, statusOutput, pointers }) : {};
    if (snapshot.unavailable) return { ...snapshot, committed: false, pushed: false };
    history = await inspectHistory({ git, remoteGit, network, branchName, head, push, log });
    const count = history.unpushedCommits?.length || 0;
    const committed = Boolean(snapshot.commit);
    const commit = snapshot.commit || head;
    const outcome = { ...(blockedModules.length ? { blockedModules } : {}), ...snapshot, ...history, committed, pushed: false, branch: branchName, commit };
    if (count) {
      const state = statusOutput || statusResult.code !== 0 ? 'Local history' : 'Working tree clean';
      await log(`💾 ${state}, ${count} unpushed commit${count === 1 ? '' : 's'}${history.unverifiedHead ? ' against cached history' : ''}: ${history.unpushedCommits.join(', ')}`);
    } else if (!depth && !committed && !history.unverifiedHead) {
      if (!statusOutput && statusResult.code === 0 && branchName && head) await log('   ℹ️ Working tree clean, no unpushed commits.', { verbose: true });
      return outcome;
    }

    let fallbackReason = useRecoveryBranch ? 'requested' : await directCommitBlocker({ git, tempDir, branchName });
    // A cached ref can outlive a deleted PR branch. Don't recreate the
    // branch from stale evidence when preserving existing commits.
    if (!committed && history.unverifiedHead) {
      await log(`⚠️ Cannot confirm whether local HEAD ${head} is published.`, { level: 'warning' });
      if (!push) return outcome;
      fallbackReason = 'remote history unavailable';
    }
    if (!fallbackReason && committed) {
      // Only a new snapshot needs to advance the local branch and refresh the index.
      const moved = await git`git update-ref -m ${'hive-mind: auto-commit on failure'} ${`refs/heads/${branchName}`} ${commit} ${head}`;
      if (moved.code === 0) {
        const reset = await git`git reset -q`;
        if (reset.code !== 0) await log(`   ⚠️ Index not refreshed after the auto-commit: ${output(reset)}`, { level: 'warning', verbose: true });
        await log(`✅ Uncommitted changes committed as ${commit.slice(0, 8)} on ${branchName}.`);
      } else {
        fallbackReason = `could not move \`${branchName}\`: ${output(moved)}`;
      }
    }
    if (!fallbackReason) {
      const direct = { ...outcome, target: 'pull-request-branch' };
      if (!push) return direct;
      const pushResult = await publish(commit, branchName, () => remoteGit`git push origin ${`${commit}:refs/heads/${branchName}`}`);
      if (pushResult.unconfirmed) {
        await log('Push outcome uncertain. Retain the checkout and verify the pull request branch.', { level: 'warning' });
        return { ...direct, commit, pushUnconfirmed: true };
      }
      if (pushResult.code === 0) {
        await log(`✅ Pushed ${commit} to ${branchName}.`);
        return { ...direct, pushed: true };
      }
      fallbackReason = `push to \`${branchName}\` was rejected: ${output(pushResult)}`;
      if (committed) {
        const undone = await git`git update-ref -m ${'hive-mind: undo auto-commit (push rejected)'} ${`refs/heads/${branchName}`} ${head} ${commit}`;
        if (undone.code === 0) await git`git reset -q`;
      }
    }

    let recoveryBranch = recoveryBranchFor(branchName);
    // Compare-and-swap so an overlapping recovery cannot lose its local ref.
    const previous = await git`git rev-parse --verify --quiet ${`refs/heads/${recoveryBranch}`}`;
    const previousId = previous.code === 1 ? null : gitObjectId(previous, 'prior recovery ref');
    if (previousId && previousId !== commit) recoveryBranch += `-${commit.slice(0, 12)}`;
    const expected = previousId === commit ? commit : '0'.repeat(commit.length);
    const recoveryRef = await git`git update-ref ${`refs/heads/${recoveryBranch}`} ${commit} ${expected}`;
    const recovery = { ...outcome, target: 'recovery-branch', recoveryBranch, fallbackReason };
    const localOutcome = recoveryRef.code === 0 ? recovery : { ...history, committed: false, pushed: false, unavailable: true, skipped: snapshot.skipped };
    if (recoveryRef.code === 0) await log(`✅ Work preserved as ${commit} on ${recoveryBranch}.`);
    else await log(`⚠️ Could not record local recovery branch ${recoveryBranch}: ${output(recoveryRef)}`, { level: 'warning' });
    if (!push || !branchName || (!depth && !count && !committed)) return localOutcome;
    const refspec = `${commit}:refs/heads/${recoveryBranch}`;
    const pushResult = await publish(commit, recoveryBranch, () => remoteGit`git push origin ${refspec}`, true);
    if (pushResult.unconfirmed) {
      await log('Push outcome uncertain. Retain the checkout and verify the recovery branch.', { level: 'warning' });
      return { ...localOutcome, commit, pushUnconfirmed: true };
    }
    if (pushResult.code === 0) {
      await log(`✅ Preserved work pushed to ${recoveryBranch}.`);
      return { ...recovery, pushed: true };
    }
    await log(`⚠️ Could not push ${recoveryBranch}: ${output(pushResult)}`, { level: 'warning' });
    return localOutcome;
  } catch (error) {
    reportError(error, { context: 'commit_uncommitted_on_critical_error', tempDir, operation: 'auto_commit_recovery' });
    await log(`⚠️ Error while preserving work before recovery (continuing anyway): ${error.message}`, { level: 'warning' });
    return { ...history, committed: false, pushed: false, unavailable: true };
  }
};

// Terminal failures during watch and auto-merge iterations bypass solve.mjs.
export const preserveFailedIteration = async params => {
  const { criticalErrorRecovery } = await import('../config/config.mjs');
  if (!criticalErrorRecovery.autoCommitUncommittedChanges) return null;
  return preservationNote(await commitUncommittedChangesOnCriticalError(params));
};

export default { BUILD_OUTPUT_DIR_PATTERN, RECOVERY_BRANCH_ENV, classifyUntrackedFiles, commitUncommittedChangesOnCriticalError, describePreservedWork, recoveryBranchFor, recoveryBranchRequested };

// Verify the remote ref even when git reported success. Failed reads never prove that a push was absent.
export async function verifyPreservationPush({ commit, ref, read, send, canCreate = false, expected }) {
  let result = await send();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (result.code !== 0 && !result.unconfirmed && !networkFailure(result, { write: true, cli: true }).transient) return result;
    const probe = await read();
    if (!completeGitOutput(probe)) break;
    const actual = probe.stdout?.toString().trim();
    if (actual === commit + '\t' + ref) return { code: 0, verified: true };
    // Only retry an ordinary fast-forward against the independently
    // fetched old head. Never recreate a missing PR branch or force a ref.
    const unchanged = expected && actual === expected + '\t' + ref;
    if (result.code === 0 || attempt > 0 || !(unchanged || (actual === '' && canCreate))) break;
    result = await send(true);
  }
  return { ...result, code: result.code || 1, unconfirmed: true };
}
