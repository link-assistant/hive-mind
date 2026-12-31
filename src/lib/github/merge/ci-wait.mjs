#!/usr/bin/env node
/**
 * GitHub Merge CI Wait Loops
 *
 * The long-running CI polling loops used by the /merge command.
 * Split from lib/github/merge/merge.mjs to maintain file size limits.
 *
 * Every wait here is cancellable: the poll delay is slept in short steps via
 * `cancellableSleep`, so pressing the Cancel button takes effect within ~100ms
 * instead of after a full poll interval.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2072
 */

import { checkPRCIStatus, getActiveBranchRuns, getWorkflowRunsForSha } from './merge.mjs';
import { cancellableSleep } from '../../runtime/interruptible-sleep.mjs';
import { findTerminalCommitCiBlocker } from '../../../ci-state/lib/pull-request-ci.mjs';
import { CI_STOP_REASONS, buildActionsDisabledMessage, buildApprovalRequiredMessage } from '../../../ci-state/lib/decision.mjs';
import { ACTIONS_STATES, probeActionsAvailability } from '../ci/actions-availability.mjs';
import { isOutOfBandRun } from '../../../ci-state/lib/states.mjs';

/**
 * Wait for CI/CD to complete with polling
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @param {Object} options - Wait options
 * @param {number} options.timeout - Maximum wait time in ms (default: 30 minutes)
 * @param {number} options.pollInterval - Polling interval in ms (default: 30 seconds)
 * @param {Function} options.onStatusUpdate - Callback for status updates
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{success: boolean, status: string, error: string|null}>} `status` is also
 *   `approval_required` or `actions_disabled` (issue #4258): waiting cannot help, a person has to act
 */
export async function waitForCI(owner, repo, prNumber, options = {}, verbose = false) {
  const {
    timeout = 30 * 60 * 1000,
    pollInterval = 30 * 1000,
    onStatusUpdate = null,
    // Issue #1269: Add timeout for callback to prevent infinite blocking
    callbackTimeout = 60 * 1000, // 1 minute max for callback
    isCancelled = null, // Issue #1407: Support early exit when cancellation is requested
    // Issue #4258: injectable for tests; when no check is registered, the HEAD runs decide whether
    // CI can still report (a run waiting for approval, GitHub Actions disabled)
    getRuns = getWorkflowRunsForSha,
    findTerminalBlocker = findTerminalCommitCiBlocker,
  } = options;

  const startTime = Date.now();

  while (Date.now() - startTime < timeout) {
    // Issue #1407: Check for cancellation before each poll to allow early exit
    if (isCancelled?.()) return { success: false, status: 'cancelled', error: 'Operation was cancelled' };

    let ciStatus;
    try {
      ciStatus = await checkPRCIStatus(owner, repo, prNumber, verbose);
    } catch (error) {
      // Issue #1269: Log and continue on CI check errors instead of crashing
      console.error(`[ERROR] /merge: Error checking CI status for PR #${prNumber}: ${error.message}`);
      verbose && console.error(`[VERBOSE] /merge: CI check error details:`, error);
      // Wait and retry
      await cancellableSleep(pollInterval, isCancelled);
      continue;
    }

    if (onStatusUpdate) {
      // Issue #1269: Wrap callback with timeout to prevent infinite blocking; #1346: capture and clear timeout handle to prevent dangling timer
      try {
        let callbackTimeoutId;
        await Promise.race([
          onStatusUpdate(ciStatus),
          new Promise((_, reject) => {
            callbackTimeoutId = setTimeout(() => reject(new Error(`Callback timeout after ${callbackTimeout}ms`)), callbackTimeout);
          }),
        ]).finally(() => clearTimeout(callbackTimeoutId));
      } catch (callbackError) {
        // Issue #1269: Log callback errors but continue processing
        console.error(`[ERROR] /merge: Status update callback failed for PR #${prNumber}: ${callbackError.message}`);
        verbose && console.error(`[VERBOSE] /merge: Callback error details:`, callbackError);
        // Continue processing even if callback fails - don't let UI issues block merging
      }
    }

    if (isCancelled?.()) return { success: false, status: 'cancelled', error: 'Operation was cancelled' };
    if (ciStatus.status === 'success') {
      if (!ciStatus.allPassed || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(ciStatus.sha)) return { success: false, status: 'unverified', error: 'Missing checked PR revision or passing conclusions' };
      return { success: true, status: 'success', allPassed: true, sha: ciStatus.sha, error: null };
    }

    if (ciStatus.status === 'failure') {
      return { success: false, status: 'failure', error: 'CI checks failed' };
    }

    if (ciStatus.status === 'terminal_github_entity_error') {
      return {
        success: false,
        status: 'terminal_github_entity_error',
        error: ciStatus.error || 'GitHub repository, pull request, issue, or branch is no longer accessible',
      };
    }

    // Issue #4258: a run waiting for a maintainer's approval never completes on its own.
    if (ciStatus.status === 'approval_required') {
      const items = ciStatus.approvalChecks || [];
      return { success: false, status: 'approval_required', error: buildApprovalRequiredMessage({ owner, repo, names: items.map(item => item.name), urls: items.map(item => item.html_url) }) };
    }

    // Issue #4258: no check registered at all. A run waiting for approval (fork PRs get no check
    // run until approved) or disabled GitHub Actions means none ever will be; out-of-band
    // dispatch/schedule runs on the same commit are ignored.
    if (ciStatus.noChecksRegistered && typeof findTerminalBlocker === 'function') {
      try {
        const runs = ciStatus.sha && typeof getRuns === 'function' ? await getRuns(owner, repo, ciStatus.sha, verbose) : [];
        const { blocker } = await findTerminalBlocker({ owner, repo, prNumber, sha: ciStatus.sha || null, runs: runs || [], verbose });
        if (blocker) return { success: false, status: blocker.type === CI_STOP_REASONS.APPROVAL_REQUIRED ? 'approval_required' : 'actions_disabled', error: blocker.message };
      } catch (assessError) {
        verbose && console.log(`[VERBOSE] /merge: Could not check whether CI can still report: ${assessError.message}`);
      }
    }

    if (ciStatus.status === 'pending') {
      if (verbose) {
        console.log(`[VERBOSE] /merge: Waiting for CI... (${Math.round((Date.now() - startTime) / 1000)}s elapsed)`);
      }
      await cancellableSleep(pollInterval, isCancelled);
      continue;
    }

    // Unknown status - wait and retry
    await cancellableSleep(pollInterval, isCancelled);
  }

  return { success: false, status: 'timeout', error: 'CI check timeout exceeded' };
}

/**
 * Issue #4258: a dispatch/schedule run that never started is not the branch's CI and may stay
 * queued forever (GitHub Actions disabled, no runner); once it runs it is waited for.
 */
const withoutUnstartedOutOfBandRuns = (activeRuns, branch, verbose) => {
  const runs = activeRuns?.runs || [];
  const kept = runs.filter(run => !(isOutOfBandRun(run) && run.status !== 'in_progress'));
  if (kept.length === runs.length) return activeRuns;
  if (verbose)
    console.log(
      `[VERBOSE] /merge: Ignoring ${runs.length - kept.length} queued out-of-band run(s) on ${branch}: ${runs
        .filter(run => !kept.includes(run))
        .map(run => `${run.name} (${run.event})`)
        .join(', ')}`
    );
  return { ...activeRuns, runs: kept, hasActiveRuns: kept.length > 0, count: kept.length };
};

/**
 * Wait for all active workflow runs on a branch to complete
 * Issue #1307: Ensures all CI runs on target branch are complete before merging
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {string} branch - Branch name (default: main)
 * @param {Object} options - Wait options
 * @param {number} options.timeout - Maximum wait time in ms (default: 45 minutes)
 * @param {number} options.pollInterval - Polling interval in ms (default: 30 seconds)
 * @param {Function} options.onStatusUpdate - Callback for status updates
 * @param {Function} [options.getActiveRuns] - getActiveBranchRuns replacement (tests)
 * @param {Function|null} [options.probeActions] - probeActionsAvailability replacement; null disables the probe
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{success: boolean, waitedForRuns: boolean, completedRuns: number, error: string|null, actionsDisabled?: boolean}>}
 */
export async function waitForBranchCI(owner, repo, branch = 'main', options = {}, verbose = false) {
  const { timeout = 45 * 60 * 1000, pollInterval = 30 * 1000, onStatusUpdate = null, isCancelled = null, getActiveRuns = getActiveBranchRuns, probeActions = params => probeActionsAvailability({ ...params, log: verbose ? message => console.log(`[VERBOSE] /merge: ${message}`) : null }) } = options;

  const startTime = Date.now();
  let totalWaitedRuns = 0;
  let actionsProbed = false;

  if (verbose) {
    console.log(`[VERBOSE] /merge: Checking for active CI runs on ${owner}/${repo} branch ${branch}...`);
  }

  while (Date.now() - startTime < timeout) {
    if (isCancelled?.()) return { success: false, waitedForRuns: totalWaitedRuns > 0, completedRuns: totalWaitedRuns, error: 'Operation was cancelled' };
    let activeRuns;
    try {
      activeRuns = withoutUnstartedOutOfBandRuns(await getActiveRuns(owner, repo, branch, verbose), branch, verbose);
    } catch (error) {
      // Log and continue on errors
      console.error(`[ERROR] /merge: Error checking branch CI: ${error.message}`);
      await cancellableSleep(pollInterval, isCancelled);
      continue;
    }

    if (onStatusUpdate) {
      try {
        await onStatusUpdate({
          hasActiveRuns: activeRuns.hasActiveRuns,
          count: activeRuns.count,
          runs: activeRuns.runs,
          elapsedMs: Date.now() - startTime,
        });
      } catch (callbackError) {
        // Log callback errors but continue
        console.error(`[ERROR] /merge: Status update callback failed: ${callbackError.message}`);
      }
    }

    if (!activeRuns.hasActiveRuns) {
      if (verbose) {
        console.log(`[VERBOSE] /merge: No active CI runs on ${branch} branch. Ready to proceed.`);
      }
      return {
        success: true,
        waitedForRuns: totalWaitedRuns > 0,
        completedRuns: totalWaitedRuns,
        error: null,
      };
    }

    // Issue #4258: runs that never started on a repository whose Actions are disabled never will.
    if (!actionsProbed && probeActions && !activeRuns.runs.some(run => run.status === 'in_progress')) {
      actionsProbed = true;
      const actions = await Promise.resolve(probeActions({ owner, repo, runs: activeRuns.runs })).catch(() => null);
      if (actions?.state === ACTIONS_STATES.DISABLED) {
        const message = buildActionsDisabledMessage({ owner, repo, workflowNames: activeRuns.runs.map(run => run.name) });
        console.warn(`[WARN] /merge: ${activeRuns.count} run(s) on ${branch} are queued and will never start: ${message}`);
        return { success: false, waitedForRuns: false, completedRuns: 0, actionsDisabled: true, error: message };
      }
    }

    totalWaitedRuns = Math.max(totalWaitedRuns, activeRuns.count);

    if (verbose) {
      const elapsedSec = Math.round((Date.now() - startTime) / 1000);
      console.log(`[VERBOSE] /merge: Waiting for ${activeRuns.count} active runs on ${branch}... (${elapsedSec}s elapsed)`);
    }

    await cancellableSleep(pollInterval, isCancelled);
  }

  // Issue #2072: a cancel landing as the timeout expires must still report 'cancelled'
  // rather than falling through to the extra API round-trip below.
  if (isCancelled?.()) return { success: false, waitedForRuns: totalWaitedRuns > 0, completedRuns: totalWaitedRuns, error: 'Operation was cancelled' };

  // Timeout reached
  // Issue #1722: if the final check throws, do NOT silently report "ready".
  // Treat it the same as still-active (force a timeout failure), so /merge
  // waits/retries instead of merging on top of a still-running CI run.
  let finalCheck;
  try {
    finalCheck = withoutUnstartedOutOfBandRuns(await getActiveRuns(owner, repo, branch, verbose), branch, false);
  } catch (error) {
    return {
      success: false,
      waitedForRuns: true,
      completedRuns: totalWaitedRuns,
      error: `Timeout reached and final CI check failed on ${branch}: ${error.message}`,
    };
  }
  if (finalCheck.hasActiveRuns) {
    return {
      success: false,
      waitedForRuns: true,
      completedRuns: totalWaitedRuns - finalCheck.count,
      error: `Timeout waiting for ${finalCheck.count} CI runs on ${branch} branch`,
    };
  }

  return {
    success: true,
    waitedForRuns: totalWaitedRuns > 0,
    completedRuns: totalWaitedRuns,
    error: null,
  };
}

export default {
  waitForCI,
  waitForBranchCI,
};
