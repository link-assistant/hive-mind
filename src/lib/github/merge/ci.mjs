#!/usr/bin/env node
/**
 * GitHub Merge Queue CI Monitoring Library
 *
 * Provides utilities for monitoring CI/CD status on commits and branches.
 * Split from lib/github/merge/merge.mjs to maintain file size limits.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1341
 */

import { getWorkflowRunsForSha } from './merge.mjs';
import { promisify } from 'util';
import { exec as execCallback } from 'child_process';
import { isTransientNetworkError, ghWithRateLimitRetry, isReadOnlyGhCommand } from '../rate-limit.mjs';
import { runShell } from '../../git-hosting/routing.mjs';
import { githubLimits } from '../../config/config.mjs';
import { cancellableSleep } from '../../runtime/interruptible-sleep.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
import { evaluateBranchCIHealth, invalidRun, unverifiedBranch, BRANCH_CI_LOOKBACK_COMMITS, BRANCH_CI_START_GRACE_MS } from '../ci/branch-ci-health.mjs';
import { summarizeRunStates } from '../../../ci-state/lib/states.mjs';
import { findTerminalCommitCiBlocker } from '../../../ci-state/lib/pull-request-ci.mjs';
import { CI_STOP_REASONS } from '../../../ci-state/lib/decision.mjs';

const execRaw = promisify(execCallback);
// Issue #1726: every gh call must be rate-limit safe.
// hive-exec-timeout-ok: every call gets githubLimits.execTimeoutMs unless it passes its own timeout
const exec = (cmd, opts) =>
  ghWithRateLimitRetry(() => runShell(execRaw, cmd, { timeout: githubLimits.execTimeoutMs, ...opts }), {
    label: `gh exec (${cmd.split(/\s+/).slice(0, 3).join(' ')})`,
    retryTruncatedReply: isReadOnlyGhCommand(cmd),
  });

/**
 * Wait for all workflow runs triggered by a specific commit to complete
 * Issue #1341: Used to wait for post-merge CI before processing the next PR
 * Issue #4258: runs are classified by the shared CI-state module: out-of-band runs
 * (workflow_dispatch, schedule, ...) never hold the wait, `startup_failure` is a failure,
 * a run waiting for approval (`action_required`) stops the wait at once, and a commit
 * whose CI cannot start because GitHub Actions is disabled stops it too.
 *
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {string} sha - Commit SHA to monitor
 * @param {Object} options - Wait options
 * @param {number} options.timeout - Maximum wait time in ms (default: 60 minutes)
 * @param {number} options.pollInterval - Polling interval in ms (default: 30 seconds)
 * @param {Function} options.onStatusUpdate - Callback for status updates
 * @param {Function} [options.getRuns] - `(owner, repo, sha, verbose) => runs` (tests)
 * @param {Function} [options.findTerminalBlocker] - findTerminalCommitCiBlocker replacement (tests)
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{success: boolean, status: string, runs: Array, failedRuns: Array, error: string|null, blocker?: Object}>}
 *   status: success | no_runs | failure | approval_required | actions_disabled | cancelled | timeout
 */
export async function waitForCommitCI(owner, repo, sha, options = {}, verbose = false) {
  const { timeout = 60 * 60 * 1000, pollInterval = 30 * 1000, onStatusUpdate = null, isCancelled = null, getRuns = getWorkflowRunsForSha, findTerminalBlocker = findTerminalCommitCiBlocker } = options;

  const startTime = Date.now();
  const cancelled = { success: false, status: 'cancelled', runs: [], failedRuns: [], error: 'Operation was cancelled' };
  const unknown = reason => ({ success: false, status: 'unverified', runs: [], failedRuns: [], error: 'Cannot verify commit CI. ' + reason });
  let lastRuns = [];
  let noRunsIterations = 0;
  const MAX_NO_RUNS_ITERATIONS = 10; // Wait up to ~5 minutes for runs to appear
  let actionsProbed = false;
  const reportedOutOfBand = new Set();

  if (verbose) {
    console.log(`[VERBOSE] /merge: Waiting for CI runs on commit ${sha.substring(0, 7)} to complete...`);
  }

  const stopFor = (blocker, runs) => {
    console.log(`[WARN] /merge: CI on commit ${sha.substring(0, 7)} cannot report: ${blocker.message}`);
    return { success: false, status: blocker.type === CI_STOP_REASONS.ACTIONS_DISABLED ? 'actions_disabled' : 'approval_required', runs, failedRuns: [], error: blocker.message, blocker };
  };

  while (Date.now() - startTime < timeout) {
    // Issue #1588: Check for cancellation before each poll to allow early exit
    if (isCancelled?.()) return { success: false, status: 'cancelled', runs: [], failedRuns: [], error: 'Operation was cancelled' };

    let allRuns;
    try {
      allRuns = await getRuns(owner, repo, sha, verbose, { throwOnError: true });
      if (isCancelled?.()) return cancelled;
      if (!Array.isArray(allRuns) || allRuns.some(run => !run)) return unknown('Unexpected workflow revision, state or conclusion.');
    } catch (error) {
      if (isCancelled?.()) return cancelled;
      const failure = diagnoseFailure('Commit CI lookup', error);
      if (!isTransientNetworkError(error)) return unknown(failure.message);
      noRunsIterations = 0;
      console.error(failure.message);
      await cancellableSleep(Math.min(pollInterval, Math.max(0, timeout - (Date.now() - startTime))), isCancelled);
      continue;
    }

    // Issue #4258: dispatch/schedule runs on the same SHA are not the commit's CI.
    const summary = summarizeRunStates(allRuns);
    const runs = summary.relevantRuns;
    if (runs.some(run => invalidRun(run, sha))) return unknown('Unexpected workflow revision, state or conclusion.');
    lastRuns = runs;
    const ignored = summary.outOfBandRuns.filter(run => run.status !== 'completed' && !reportedOutOfBand.has(run.id));
    for (const run of ignored) {
      reportedOutOfBand.add(run.id);
      if (verbose) console.log(`[VERBOSE] /merge: Ignoring out-of-band run ${run.name} (${run.event}, ${run.status}): ${run.html_url}`);
    }

    // Issue #4258: an approval, or disabled Actions while nothing has started, never resolves by waiting.
    const probeActions = !actionsProbed && !runs.some(run => run.status === 'in_progress' || run.status === 'completed');
    let terminal;
    try {
      terminal = await findTerminalBlocker({ owner, repo, sha, runs: allRuns, probeActions, verbose });
    } catch (error) {
      return isCancelled?.() ? cancelled : unknown(diagnoseFailure('CI blocker lookup', error).message);
    }
    if (isCancelled?.()) return cancelled;
    if (probeActions && terminal?.actions) actionsProbed = true;
    if (terminal?.blocker) return stopFor(terminal.blocker, runs);

    // Handle case where no runs exist yet (CI hasn't started)
    if (runs.length === 0) {
      noRunsIterations++;
      if (noRunsIterations >= MAX_NO_RUNS_ITERATIONS) {
        // No CI runs after waiting - assume no CI is configured or it's optional
        if (verbose) {
          console.log(`[VERBOSE] /merge: No CI runs found for commit ${sha.substring(0, 7)} after ${MAX_NO_RUNS_ITERATIONS} checks. Proceeding.`);
        }
        return { success: true, status: 'no_runs', runs: [], failedRuns: [], error: null };
      }
      if (verbose) {
        console.log(`[VERBOSE] /merge: No CI runs yet for commit ${sha.substring(0, 7)} (attempt ${noRunsIterations}/${MAX_NO_RUNS_ITERATIONS}). Waiting...`);
      }
      await cancellableSleep(Math.min(pollInterval, Math.max(0, timeout - (Date.now() - startTime))), isCancelled);
      continue;
    }

    // Reset counter when runs appear
    noRunsIterations = 0;

    // Check run statuses
    const completedRuns = summary.completedRuns;
    const inProgressRuns = [...summary.pendingChecks, ...summary.queuedChecks];
    // A cancelled run on the merge commit still means the commit was not verified.
    const failedRuns = [...summary.failedChecks, ...summary.cancelledChecks];
    const successRuns = summary.passedChecks;

    // Report status
    if (onStatusUpdate) {
      try {
        await onStatusUpdate({
          sha,
          totalRuns: runs.length,
          completedRuns: completedRuns.length,
          inProgressRuns: inProgressRuns.length,
          failedRuns: failedRuns.length,
          successRuns: successRuns.length,
          runs,
          elapsedMs: Date.now() - startTime,
        });
      } catch (callbackError) {
        console.error(`[ERROR] /merge: Status update callback failed: ${diagnoseFailure('CI status notification', callbackError).message}`);
      }
    }

    if (isCancelled?.()) return cancelled;
    // All runs completed
    if (inProgressRuns.length === 0) {
      // Check for failures
      if (failedRuns.length > 0) {
        if (verbose) {
          console.log(`[VERBOSE] /merge: CI completed with ${failedRuns.length} failure(s) for commit ${sha.substring(0, 7)}`);
          for (const run of failedRuns) {
            console.log(`[VERBOSE] /merge:   - FAILED: ${run.name} (${run.conclusion}): ${run.html_url}`);
          }
        }
        return {
          success: false,
          status: 'failure',
          runs,
          failedRuns,
          error: `${failedRuns.length} CI run(s) failed: ${failedRuns.map(r => r.name).join(', ')}`,
        };
      }

      if (!summary.allPassed) return unknown('Missing passing conclusions.');
      // All passed
      if (verbose) {
        console.log(`[VERBOSE] /merge: All ${completedRuns.length} CI runs passed for commit ${sha.substring(0, 7)}`);
      }
      return { success: true, status: 'success', runs, failedRuns: [], error: null };
    }

    // Still waiting
    if (verbose) {
      const elapsedSec = Math.round((Date.now() - startTime) / 1000);
      console.log(`[VERBOSE] /merge: Waiting for ${inProgressRuns.length} CI run(s) to complete... (${elapsedSec}s elapsed)`);
    }

    await cancellableSleep(Math.min(pollInterval, Math.max(0, timeout - (Date.now() - startTime))), isCancelled);
  }

  // Issue #2072: a cancel that lands while the timeout is expiring must still report
  // 'cancelled' rather than falling through to an extra API round-trip below.
  if (isCancelled?.()) {
    return { success: false, status: 'cancelled', runs: [], failedRuns: [], error: 'Operation was cancelled' };
  }

  // Timeout reached
  return {
    success: false,
    status: 'timeout',
    runs: lastRuns,
    failedRuns: [],
    error: `Timeout waiting for CI runs on commit ${sha.substring(0, 7)}`,
  };
}

/**
 * Check if the default branch has any recent failed CI runs
 * Issue #1341: Used to detect pre-existing failures before starting the merge queue
 * Issue #1425: Fixed to resolve the actual HEAD SHA first, then check CI for that SHA,
 *              so that in-progress runs on the latest commit are not mistaken for failures.
 * Issue #2404: When HEAD has no branch CI of its own (e.g. a release version-bump commit pushed
 *              with GITHUB_TOKEN, which starts no workflows), judge the newest first-parent
 *              ancestor that does — see lib/github/ci/branch-ci-health.mjs.
 *
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {string} branch - Branch name (usually 'main' or 'master')
 * @param {Object} [options] - Check options
 * @param {number} [options.lookback] - Max first-parent commits to inspect (default BRANCH_CI_LOOKBACK_COMMITS)
 * @param {number} [options.graceMs] - Grace period for a fresh HEAD without runs (default BRANCH_CI_START_GRACE_MS)
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{healthy: boolean, pending: boolean, failedRuns: Array, pendingRuns: Array, error: string|null, headSha?: string|null, checkedSha?: string|null, skippedCommits?: number}>}
 */
export async function checkBranchCIHealth(owner, repo, branch = 'main', options = {}, verbose = false) {
  const log = message => {
    if (verbose) console.log(`[VERBOSE] /merge: ${message}`);
  };
  const lookback = options?.lookback || BRANCH_CI_LOOKBACK_COMMITS;

  const getRuns = options?.getRuns ?? getWorkflowRunsForSha;
  const readCommits = async (read = exec) => {
    // Only the newest first-parent candidates are needed.
    /* eslint-disable-next-line gh-paginate/require-gh-paginate */
    const { stdout } = await read(`gh api "repos/${owner}/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=${lookback}"`);
    const rows = JSON.parse(stdout);
    if (!Array.isArray(rows) || !rows.length || rows.some(row => !/^[a-f0-9]{7,64}$/i.test(row?.sha))) throw new Error('Missing branch commit identity');
    return rows.map(row => ({ sha: row.sha, parent: row.parents?.[0]?.sha ?? row.parents?.[0]?.hash ?? row.parent_ids?.[0], date: row.commit?.committer?.date }));
  };
  try {
    const commits = await readCommits(options?.read);
    const health = await evaluateBranchCIHealth({ branch, commits, lookback, graceMs: options?.graceMs ?? BRANCH_CI_START_GRACE_MS, log, getRuns: sha => getRuns(owner, repo, sha, verbose, { throwOnError: true }) });
    if ((await readCommits(options?.read))[0].sha !== health.headSha) return unverifiedBranch('Branch head moved during CI verification. Check the new revision.');
    return health;
  } catch (error) {
    return unverifiedBranch(diagnoseFailure('Branch CI verification', error).message);
  }
}

/**
 * Get the merge commit SHA for a merged pull request
 * Issue #1341: Used to track the commit that triggers post-merge CI
 *
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{sha: string|null, error: string|null}>}
 */
export async function getMergeCommitSha(owner, repo, prNumber, verbose = false) {
  try {
    const { stdout } = await exec(`gh pr view ${prNumber} --repo ${owner}/${repo} --json mergeCommit --jq '.mergeCommit.oid'`);
    const sha = stdout.trim();

    if (!/^[a-f0-9]{7,64}$/i.test(sha)) {
      if (verbose) {
        console.log(`[VERBOSE] /merge: PR #${prNumber} has no merge commit (may not be merged yet)`);
      }
      return { sha: null, error: 'PR is not merged or merge commit not available' };
    }

    if (verbose) {
      console.log(`[VERBOSE] /merge: PR #${prNumber} merge commit: ${sha.substring(0, 7)}`);
    }

    return { sha, error: null };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error getting merge commit for PR #${prNumber}: ${diagnoseFailure('PR read', error).message}`);
    }
    return { sha: null, error: diagnoseFailure('PR read', error).message };
  }
}

/**
 * Get the lifecycle state of a pull request (OPEN / CLOSED / MERGED) along
 * with its mergeability state. Used by the sequential auto-resolve pass
 * (issue #1807) to poll until a `/solve <pr> --auto-merge` session either
 * lands the PR or fails.
 *
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{state: string|null, mergeStateStatus: string|null, mergeable: string|null, error: string|null}>}
 */
export async function getPRStatus(owner, repo, prNumber, verbose = false) {
  try {
    const { stdout } = await exec(`gh pr view ${prNumber} --repo ${owner}/${repo} --json state,mergeStateStatus,mergeable`);
    const pr = JSON.parse(stdout.trim());
    if (!['OPEN', 'CLOSED', 'MERGED'].includes(pr.state)) throw new Error('Unavailable pull request state');
    if (verbose) {
      console.log(`[VERBOSE] /merge: PR #${prNumber} state=${pr.state}, mergeStateStatus=${pr.mergeStateStatus}, mergeable=${pr.mergeable}`);
    }
    return {
      state: pr.state || null,
      mergeStateStatus: pr.mergeStateStatus || null,
      mergeable: pr.mergeable || null,
      error: null,
    };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error getting PR #${prNumber} status: ${diagnoseFailure('PR read', error).message}`);
    }
    return { state: null, mergeStateStatus: null, mergeable: null, error: diagnoseFailure('PR read', error).message };
  }
}

export default {
  waitForCommitCI,
  checkBranchCIHealth,
  getMergeCommitSha,
  getPRStatus,
};
