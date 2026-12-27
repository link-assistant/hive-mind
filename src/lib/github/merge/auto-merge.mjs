#!/usr/bin/env node
import { codacyFeedback, isCodacy } from '../../../ci-state/lib/provider.mjs';
import { recheckForkSession } from '../repositories/fork-access.mjs';
import { promptText } from '../../prompts/prompt-text.mjs';
import { closedIssueMergePolicy } from '../solve/closed-issue.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';

/**
 * Auto-merge and auto-restart-until-mergeable module for solve.mjs
 * Handles automatic merging of PRs and continuous restart until PR becomes mergeable
 *
 * Uses shared utilities from lib/github/solve/restart-shared.mjs for common functions.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1190
 */
// Check if use is already defined globally (when imported from solve.mjs)
// If not, fetch it (when running standalone)
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const use = globalThis.use;
// Use command-stream for consistent $ behavior across runtimes
const { $: __rawDollar$ } = await use('command-stream');
const { wrapDollarWithGhRetry } = await import('../rate-limit.mjs');
const $ = wrapDollarWithGhRetry(__rawDollar$);
// Import shared library functions
const lib = await import('../../../lib.mjs');
const { log, cleanErrorMessage, formatAligned, formatToolExecutionFailure, extractToolErrorCore, getLogFile } = lib;
// Note: We don't use detectAndCountFeedback from lib/github/solve/feedback.mjs
// because we have our own non-bot comment detection logic that's more
// appropriate for auto-restart-until-mergeable mode
const { reportError } = await import('../../telemetry/sentry.mjs');
const { mergePullRequest, getDetailedCIStatus, rerunWorkflowRun, cancelWorkflowRun, getWorkflowRunsForSha, getWorkflowRunJobsCount, getAllActiveRepoRuns, checkCIConsensus } = await import('./merge.mjs');
const { createStuckCiMonitor } = await import('./auto-merge-stuck-ci.mjs'); // Issue #4048: explain stuck CI waits, recover ghost runs
const { createWatchProgress, createWatchStallGuard, runWatchWithProgress } = await import('../../cli/solve/watch-progress.mjs'); // Issue #4091: phase markers, stalled checks, final decision
// Issue #2182: guard rails for this loop (wall-clock ceiling, draft self-heal,
// classified merge failures). See lib/github/merge/auto-merge-guards.mjs.
const autoMergeGuards = await import('./auto-merge-guards.mjs');
const { announceUsageLimitWait, buildDeliberateDraftFeedback, DRAFT_RECHECK_DELAY_MS, evaluateWatchTimeout, resolveDraftBlocker, resolveMergeFailure, revertPlaceholderBeforeMerge } = autoMergeGuards;
// Re-exported so callers and tests keep a single entry point for the watch loop.
export const { DEFAULT_WATCH_TIMEOUT_HOURS, normalizeWatchTimeoutHours } = autoMergeGuards;
const { sanitizeLogContent, attachLogToGitHub, getLastLogAttachOutcome, getToolDisplayName } = await import('../index.mjs');

// Import shared utilities from the restart-shared module
import * as restartShared from '../solve/restart-shared.mjs';
const { checkPRMerged, checkForUncommittedChanges, getUncommittedChangesDetails, executeToolIteration, buildAutoRestartInstructions, buildUncommittedChangesFeedback, isUsageLimitReached } = restartShared;
// Issue #1931: deleted/inaccessible repositories, PRs, issues, and branches
// are terminal states for long-running watch loops, not retryable CI states.
const { checkGitHubTerminalState } = await import('../terminal-state.mjs');
// Issue #2144: these probes answer with a ~33 KB pull request and a full issue object on every
// iteration; bind the quiet options to the injected `$` so the payloads stay out of the log.
const { quietProbe } = await import('../../runtime/quiet-probe.mjs');
// Issue #2144: a closed linked issue is NOT terminal — it can hold the final
// automatic merge. Every stop of this loop is also published as a GitHub comment
// stating exactly why it stopped.
const { reportAutomationStop } = await import('../../automation/automation-stop-reporting.mjs');
// Issue #2301: a failed AI session in this loop fails the run (see lib/automation/automation-failure.mjs).
const { recordLoopToolFailure } = await import('../../automation/automation-failure.mjs');
// Issue #2306: never auto-merge a pull request that leaves required issues open.
const { checkClosingReferencesBeforeMerge } = await import('../solve/ensure-sub-issues.mjs');
// Issue #2395: never auto-merge a pull request that is not linked to its issue; a breaker stop continues with feedback.
const { ensureIssueLinkBeforeMerge } = await import('../pulls/pr-issue-link-merge-gate.mjs');
const { isRestartWithFeedback, reportSessionStoppedForFeedback } = await import('./auto-merge-session-stop.mjs');
import { captureAttemptLog } from '../../../recovery/attempt-log.mjs';
const { resumeAfterToolKill } = await import('../../cli/solve/tool-kill-resume.mjs'); // Issue #2408
// Import validation functions for time parsing (used for usage limit wait)
const { calculateWaitTime } = await import('../../cli/solve/validation.mjs');
// Import configuration (used for limit reset buffer and jitter)
import { commitUncommittedChangesOnCriticalError, preservationNote, preserveFailedIteration } from '../../git/critical-error-commit.mjs';
import { ciFailureRepeat, limitReset } from '../../config/config.mjs';
// Import helper functions extracted for file size management (Issue #1593)
const { checkForExistingComment, checkForNonBotComments, checkForIssueMetadataChanges, getMergeBlockers, logTerminalCiBlocker, shouldResetNoRunsCounter, trackAuthenticatedUserCommentsSince, nextMonotonicCheckTime } = await import('./auto-merge-helpers.mjs');
// Issue #1769: cancelled/stale CI re-run failures need a human action stop, not polling forever.
const { buildCancelledCIReviewComment, getRetriggerableWorkflowRuns, shouldStopForCancelledCIReview } = await import('../ci/cancelled-ci-rerun.mjs');

// Issue #1625: Shared marker constants + posting/tracking helpers
const { READY_FOR_REVIEW_MARKER, AUTO_RESUME_ON_LIMIT_RESET_MARKER, AUTO_RESTART_ON_LIMIT_RESET_MARKER, AUTO_RESTART_UNTIL_MERGEABLE_LOG_MARKER, AUTO_MERGED_MARKER, postTrackedComment } = await import('../comments/tool-comments.mjs');
// Issue #2148: in-process usage-limit continuations bypass startWorkSession,
// so post their session boundary explicitly before invoking `--resume`.
const { postWorkSessionStartComment, SESSION_TYPES } = await import('../../cli/solve/session.mjs');
const { buildReadyForReviewComment } = await import('../reviews/external-review-limit.mjs');
// Issue #1728: Per-iteration working session summary attachment helper
// Issue #1763: Per-iteration PR ↔ issue link verification (so a clobbered
// PR body is restored before the next stop condition fires).
const { maybeAttachWorkingSessionSummary, ensurePullRequestIssueLink } = await import('../solve/results.mjs');
// Issue #1574: Interruptible sleep so CTRL+C is never blocked by a lingering timer
const { interruptibleSleep, isShutdownInProgress, parkIfShuttingDown } = await import('../../runtime/interruptible-sleep.mjs');
const { formatAutoIterationLimit, hasReachedAutoIterationLimit, normalizeAutoIterationLimit, shouldSyncBeforeRestart } = await import('../../automation/auto-iteration-limits.mjs');
// Issue #2119: one auto-restart budget shared with lib/github/solve/watch.mjs (both loops run in one process).
const autoRestartBudget = await import('../../automation/auto-restart-budget.mjs');
const { beginAutoRestartBudget, consumeAutoRestartIteration, formatAutoRestartLabel, formatAutoRestartLimit, getRemainingAutoRestartIterations, hasExhaustedAutoRestartBudget } = autoRestartBudget;
const { buildAutoRestartComment, failOnAutoRestartBudgetExhausted } = await import('../../automation/auto-restart-exhaustion.mjs');
const { collectRestartEvidence, createCiFailureRepeatTracker, formatReasonWithEvidence } = await import('../../sessions/restart-evidence.mjs'); // Issue #2293: evidence for every restart reason
const { handleBillingLimitBlocker } = await import('../../automation/billing-limit-stop.mjs');
// Issue #2247 (H3): a restart is only worth its cost when the previous session
// changed something. Five byte-identical sessions is a stall, not progress.
const { failOnRepeatedCiFailure, stopWhenSessionRepeated } = await import('../../sessions/progress.mjs');
// Issue #2839: every failing check must be fixed, pre-existing ones too; evidence spares the AI the diagnosis.
const { buildCiFailureGuidance, buildPreExistingCiFeedback, detectPreExistingCiFailures } = await import('../ci/ci-pre-existing-failure.mjs');
// Issue #2119: an empty pull request must not be reported as ready to merge.
const { buildEmptyPullRequestBlocker, getPullRequestChangeStats } = await import('../pulls/pull-request-changes.mjs');
// Issue #2263: a terminal session failure is a run-wide readiness veto (no draft heal, no later "Ready to merge").
const { getPullRequestLeftInDraft } = await import('../pulls/pr-draft-state.mjs');
// Issues #1895/#3355: mergePullRequest closes (or reports) the intended issues GitHub leaves open.
const { appendIssueClosingSection, formatIssueClosingReport, issueClosingOptions } = await import('../issues/post-merge-issue-closing.mjs');
// Issue #4082: unresolved review threads, merge prerequisites and a review window before readiness.
const { createReviewGate, resolveReviewGateOptions } = await import('./auto-merge-review-gate.mjs');
const { buildReadyCiLine, createReadyCommentState, postReadyStatusComment, resetReadyCommentState } = await import('./auto-merge-ready-comment.mjs');
const shouldDeleteBranchAfterMerge = argv => argv.autoDeleteBranchOnMerge || argv.deleteBranchAfterMerge || false;

/** Watch and restart until mergeable with timestamped progress (#4091). */
export const watchUntilMergeable = params => runWatchWithProgress({ params, run: runWatchLoop, lib });
const runWatchLoop = async (params, watch) => {
  const { issueUrl, owner, repo, issueNumber, prNumber, prBranch, branchName, tempDir, argv } = params;
  const rawWatchInterval = argv.watchInterval || 60; // seconds
  // Issue #1567: Minimum 120s interval to conserve API rate limits while keeping responsiveness
  const MIN_CI_CHECK_INTERVAL_SECONDS = 120;
  const watchInterval = Math.max(rawWatchInterval, MIN_CI_CHECK_INTERVAL_SECONDS);
  const isAutoMerge = argv.autoMerge || false;
  // Issue #2119: join the shared budget instead of starting a second counter.
  beginAutoRestartBudget({ maxIterations: argv.autoRestartMaxIterations });
  const maxAutoResumeIterations = normalizeAutoIterationLimit(argv.autoResumeMaxIterations);
  // Issue #1503/#1573/#1612: repo-wide action gating is opt-in strict mode.
  // The config default may be bypassed when this module is reused directly, so normalize here.
  const waitForAllRepoActionsFlag = argv.waitForAllActionsInRepositoryBeforeMergeable ?? argv['wait-for-all-actions-in-repository-before-mergeable'] ?? argv.waitForAllActionsInRepositoryBeforeMergable ?? argv['wait-for-all-actions-in-repository-before-mergable'] ?? false;
  // Track latest session data across all iterations for accurate pricing
  let latestSessionId = null;
  const codacyAttempts = new Set();
  const attachLogWithNotice = prNumber && (argv.attachLogs || argv['attach-logs']) ? leadingSection => attachLogToGitHub({ logFile: getLogFile(), targetType: 'pr', targetNumber: prNumber, owner, repo, $, log, sanitizeLogContent, verbose: argv.verbose, sessionId: latestSessionId, tempDir, argv, requestedModel: argv.originalModel || argv.model, tool: argv.tool || 'claude', leadingSection }) : null; // Issue #2563: a held-back merge publishes unattached AI work with its reason, in one comment
  let latestAnthropicCost = null;
  // Issue #1323: Track actual AI restarts separately from check cycle iterations
  // Issue #2119: the count now lives in the shared budget module, so restarts
  // already spent by the watch loop earlier in this run are counted here too.
  let limitResumeCount = 0;
  let toolKillResumeCount = 0; // Issue #2408: in-process resumes after a SIGKILL (OOM)
  // Issue #1371: In-memory dedup for "Ready to merge" comment (per-session, not all-time)
  const readyCommentState = createReadyCommentState(); // Issue #1371: one "Ready to merge" comment per head SHA
  let currentBackoffSeconds = watchInterval;
  // Issue #1503: Track consecutive "no workflow runs" checks per-SHA (reset on new push)
  let consecutiveNoRunsChecks = 0;
  let lastKnownHeadSha = null;
  // Issue #2211: revert a leftover solver placeholder at most once per watch.
  let placeholderCleanupAttempted = false;
  // Issue #1567: Initial cooldown to let CI register and solution logs post
  const INITIAL_COOLDOWN_SECONDS = MIN_CI_CHECK_INTERVAL_SECONDS;
  // Issue #2182: this loop used to be `while (true)` with no wall-clock ceiling
  // at all, so a permanently failing merge kept a single task "processing" for
  // 4d 12h 13m. The timeout is the last-resort backstop below the specific
  // fixes (draft detection, merge-failure classification).
  const watchTimeoutHours = normalizeWatchTimeoutHours(argv.autoRestartUntilMergeableTimeoutHours ?? argv['auto-restart-until-mergeable-timeout-hours']);
  const watchStartedAt = watch.startedAt;
  const watchProgress = createWatchProgress({ watchStartedAt, watchTimeoutHours });
  const stallGuard = createWatchStallGuard({ log });
  const parkOnShutdown = () => parkIfShuttingDown(log, reason => formatAligned('🛑', 'Monitoring stopped:', `${reason} received — waiting for the interrupt handler to finish`, 2));
  const stopWatch = async (reason, message, details = []) => {
    await reportAutomationStop({ $, owner, repo, targetNumber: prNumber, reason, mode: 'auto-restart-until-mergeable', message, details, verbose: argv.verbose, log });
    return { success: false, reason, latestSessionId, latestAnthropicCost };
  };
  // Issue #2182: consecutive failed `gh pr merge` attempts, and how many times
  // we silently restored "ready for review" on a pull request left as a draft.
  // Mutable on purpose: the guard helpers update it in place.
  const guardState = { consecutiveMergeFailures: 0, draftSelfHealCount: 0 };
  const reviewGate = createReviewGate({ owner, repo, prNumber, issueNumber, commandRunner: quietProbe($), options: resolveReviewGateOptions(argv), log, formatAligned });

  await log('');
  await log(formatAligned('🔄', 'AUTO-RESTART-UNTIL-MERGEABLE MODE ACTIVE', ''));
  await log(formatAligned('', 'Monitoring PR:', `#${prNumber}`, 2));
  await log(formatAligned('', 'Mode:', isAutoMerge ? 'Auto-merge (will merge when ready)' : 'Auto-restart-until-mergeable (will NOT auto-merge)', 2));
  await log(formatAligned('', 'Checking interval:', `${watchInterval} seconds (minimum: ${MIN_CI_CHECK_INTERVAL_SECONDS}s)`, 2));
  await log(formatAligned('', 'Initial cooldown:', `${INITIAL_COOLDOWN_SECONDS} seconds`, 2));
  await log(formatAligned('', 'Max restart iterations:', formatAutoRestartLimit(), 2));
  await log(formatAligned('', 'Max limit resumes:', formatAutoIterationLimit(maxAutoResumeIterations), 2));
  await log(formatAligned('', 'Watch timeout:', watchTimeoutHours > 0 ? `${watchTimeoutHours} hour(s)` : 'unlimited', 2));
  await log(formatAligned('', 'Wait for all repo actions:', waitForAllRepoActionsFlag ? 'Yes (strict repo-wide safety)' : 'No (PR-scoped CI only)', 2));
  await log(formatAligned('', 'Stop conditions:', 'PR merged, PR closed, or becomes mergeable', 2));
  await log(formatAligned('', 'Restart triggers:', 'New comments and reviews, unresolved review threads, review bot findings, issue title/description edits, CI failures, merge conflicts', 2));
  await log(formatAligned('', 'Review bots:', reviewGate.describeReviewBots(), 2));
  if (!isAutoMerge && reviewGate.options.reviewWindowMinutes > 0) await log(formatAligned('', 'Review window:', `${reviewGate.options.reviewWindowMinutes} minute(s) before announcing readiness`, 2));
  // Issue #1708: Surface that --auto-input-until-mergeable streamed feedback
  // into the prior session, so any restart triggered here is a fallback.
  if (argv.autoInputUntilMergeable) {
    await log(formatAligned('', 'Streaming-first:', '--auto-input-until-mergeable was active; this loop is the fallback', 2));
  }
  await log('');

  // Issue #2263: a failed session still vetoes "ready for review" - the draft
  // stays. Issue #2312: but it no longer ends the loop before any restart; the
  // draft blocker below restarts the AI with the failure as feedback, and only an
  // exhausted restart budget stops the run.
  const readinessVeto = getPullRequestLeftInDraft({ owner, repo, prNumber });
  if (readinessVeto?.kind === 'failure') {
    await log(formatAligned('⚠️', 'Previous session failed:', `${readinessVeto.reason || 'verification did not succeed'} - the next AI session will get this as feedback`, 2), { level: 'warning' });
  }

  await log('Press Ctrl+C to stop watching manually');
  await log('');
  // Issue #4082: the feedback window opens before the cooldown. A review bot
  // posts its finding a minute or two after the PR is marked ready, which is
  // inside the cooldown; starting the window after it hid such comments.
  let lastCheckTime = new Date();
  // Issue #1567: Wait for initial cooldown before first check.
  // This gives CI/CD time to start and solution logs time to be posted.
  await log(formatAligned('⏳', 'Initial cooldown:', `Waiting ${INITIAL_COOLDOWN_SECONDS}s before first check...`));
  watchProgress.startCheck(0);
  await interruptibleSleep(INITIAL_COOLDOWN_SECONDS * 1000);
  await log(formatAligned('✅', 'Cooldown complete:', 'Starting monitoring loop'));
  await log('');
  let iteration = 0;
  // Issue #2007: Track the issue title/body across iterations so the
  // restart/resume fallback can detect user edits to those surfaces and deliver
  // them as feedback to the next session. The first check seeds the baseline.
  let issueMetadataSnapshot = null;
  const ciRepeatTracker = createCiFailureRepeatTracker({ stopAfter: ciFailureRepeat.stopAfter }); // Issue #2293: same failing checks restart after restart
  const stuckCiMonitor = createStuckCiMonitor({ owner, repo, prNumber, log, formatAligned, verbose: argv.verbose, $, postComment: postTrackedComment, getWorkflowRunsForSha, getWorkflowRunJobsCount, cancelWorkflowRun, rerunWorkflowRun }); // Issue #4048
  monitoring: while (true) {
    // Issue #4048: after /stop or CTRL+C, start no new GitHub checks while the interrupt handler uploads the log.
    await parkOnShutdown();
    watch.checks = ++iteration;
    const currentTime = new Date();
    watchProgress.startCheck(iteration);
    // Issue #2182: bound monitoring time outside scheduled Antigravity quota waits.
    const watchTimeout = evaluateWatchTimeout({ watchTimeoutHours, watchStartedAt, now: Date.now(), pausedMs: watchProgress.pausedMs, checksCompleted: iteration - 1 });
    if (watchTimeout) {
      await log('');
      await log(formatAligned('⏱️', 'WATCH TIMEOUT REACHED:', watchTimeout.message, 2), { level: 'error' });
      await log('');
      return await stopWatch('watch_timeout', watchTimeout.message, watchTimeout.details);
    }
    const terminalState = await checkGitHubTerminalState({ argv, log, owner, repo, issueNumber, prNumber, sourceBranchName: prBranch || branchName, commandRunner: quietProbe($) });
    if (terminalState.terminal && terminalState.success) {
      await log('');
      await log(formatAligned('🎉', 'PR MERGED!', 'Stopping auto-restart-until-mergeable mode'));
      await log(formatAligned('', 'Pull request:', `#${prNumber} has been merged`, 2));
      await log('');
      return { success: true, reason: 'merged', latestSessionId, latestAnthropicCost };
    }
    if (terminalState.terminal) {
      await log('');
      await log(formatAligned('❌', 'GITHUB TARGET UNAVAILABLE:', terminalState.message, 2), { level: 'error' });
      for (const detail of terminalState.details || []) {
        await log(formatAligned('', 'Detail:', detail, 4), { level: 'error' });
      }
      await log(formatAligned('', 'Action:', 'Stopping auto-restart-until-mergeable mode', 2), { level: 'error' });
      await log('');
      // Issue #2144: report the stop on GitHub instead of exiting silently.
      await reportAutomationStop({ $, owner, repo, targetNumber: prNumber, reason: terminalState.reason, mode: 'auto-restart-until-mergeable', message: terminalState.message, details: terminalState.details, verbose: argv.verbose, log });
      return { success: false, reason: terminalState.reason, latestSessionId, latestAnthropicCost };
    }
    // Issue #2144: issue-scoped problems (closed / deleted linked issue) never
    // stop this loop. They are carried to the merge decision below.
    // For auto-merge the closing-reference check refreshes the issue after CI.
    const issueMergeBlockers = terminalState.mergeBlockers.filter(blocker => !isAutoMerge || blocker.reason !== 'issue_closed');
    if (issueMergeBlockers.length > 0 && iteration === 1) {
      for (const blocker of issueMergeBlockers) {
        await log(formatAligned('⚠️', 'Linked issue:', `${blocker.message} Continuing to make the pull request mergeable.`, 2), { level: 'warning' });
      }
    }
    await log(formatAligned('🔍', `Check #${iteration}:`, currentTime.toISOString()));

    try {
      // Issue #1503: Get current HEAD SHA to detect new pushes and reset no-runs counter
      const currentHeadSha = terminalState.data?.pr?.head?.sha;
      if (currentHeadSha && currentHeadSha !== lastKnownHeadSha) {
        if (lastKnownHeadSha !== null) {
          await log(formatAligned('🔄', 'New commit detected:', `${lastKnownHeadSha.substring(0, 7)} → ${currentHeadSha.substring(0, 7)} (resetting CI check counter)`, 2));
        }
        lastKnownHeadSha = currentHeadSha;
        consecutiveNoRunsChecks = 0;
        // Issue #2182: a new commit is a genuinely new merge attempt.
        guardState.consecutiveMergeFailures = 0;
        // Issue #1503: Also reset the "Ready to merge" dedup state when SHA changes,
        // so a new "Ready to merge" comment can be posted for the new commit's CI results.
        resetReadyCommentState(readyCommentState);
        reviewGate.resetReviewWindow();
      }
      // Issue #1503: Increment counter; getMergeBlockers uses it as a safety valve
      consecutiveNoRunsChecks++;
      // Get merge blockers
      // Issue #4091: a probe that never answers is logged and skipped (repeated stalls end monitoring); /stop parks right after it.
      const probe = await stallGuard.probeCheck(iteration, () => getMergeBlockers(owner, repo, prNumber, argv.verbose, consecutiveNoRunsChecks, prBranch), parkOnShutdown);
      if (probe.stop) return await stopWatch('watch_stalled', probe.message);
      const { blockers, noCiConfigured, noCiTriggered, workflowRunConclusions, ciStatus, mergeStatus, noWorkflowRunsForCommit } = probe.value;
      if (currentHeadSha && ciStatus?.sha && currentHeadSha !== ciStatus.sha) {
        await log('Pull request head changed during CI inspection. Refreshing checks.');
        continue;
      }
      watchProgress.report({ blockers });
      const terminalGitHubBlocker = blockers.find(b => b.type === 'terminal_github_entity_error');
      if (terminalGitHubBlocker) {
        await log('');
        await log(formatAligned('❌', 'GITHUB TARGET UNAVAILABLE:', terminalGitHubBlocker.message, 2), { level: 'error' });
        for (const detail of terminalGitHubBlocker.details || []) {
          await log(formatAligned('', 'Detail:', detail, 4), { level: 'error' });
        }
        await log(formatAligned('', 'Action:', 'Stopping auto-restart-until-mergeable mode', 2), { level: 'error' });
        await log('');
        await reportAutomationStop({ $, owner, repo, targetNumber: prNumber, reason: 'terminal_github_entity_error', mode: 'auto-restart-until-mergeable', message: terminalGitHubBlocker.message, details: terminalGitHubBlocker.details, verbose: argv.verbose, log });
        return { success: false, reason: 'terminal_github_entity_error', latestSessionId, latestAnthropicCost };
      }
      const terminalCiBlocker = await logTerminalCiBlocker(blockers, 'auto-restart-until-mergeable'); // Issue #4258: Actions disabled or approval needed; a person has to act
      if (terminalCiBlocker) return await stopWatch(terminalCiBlocker.type, terminalCiBlocker.message, terminalCiBlocker.details);
      // Issue #2182: a pull request that is still a draft while no AI session is
      // running is a leftover from a restart iteration (executeToolIteration
      // drafts the PR on entry). GitHub answers mergeable=MERGEABLE/CLEAN for it,
      // so nothing else in this loop notices — the merge then fails with
      // "Pull Request is still a draft" on every single check. Restore
      // "ready for review" here instead of burning an AI restart iteration.
      let deliberateDraft = null;
      if (blockers.find(b => b.type === 'draft')) {
        const decision = await resolveDraftBlocker({ owner, repo, prNumber, $, log, formatAligned, reportError, reportAutomationStop, verbose: argv.verbose, state: guardState });
        if (decision.action === 'stop') {
          return { success: false, reason: decision.reason, latestSessionId, latestAnthropicCost };
        }
        if (decision.action === 'retry') {
          lastCheckTime = currentTime;
          await interruptibleSleep(DRAFT_RECHECK_DELAY_MS);
          continue;
        }
        // Issue #2312: a draft left on purpose is answered with an AI restart.
        if (decision.action === 'restart') deliberateDraft = decision.deliberate;
      }
      // Issue #1503/#1918: Reset counter when CI checks exist (safety valve only for
      // consecutive "no runs"). Issue #1918: do NOT reset while getMergeBlockers is still
      // waiting for PR-triggered workflow runs to register (noWorkflowRunsForCommit). A
      // 'success' status from external-only checks (e.g. CodeRabbit) on a fork PR whose
      // workflow only triggers on `push` previously reset the counter every iteration,
      // pinning it at "check 1/5" forever and hanging /merge for over an hour.
      if (shouldResetNoRunsCounter(ciStatus, noWorkflowRunsForCommit)) {
        // CI checks exist (pending, success, failure, etc.) — the "no runs" counter is irrelevant
        consecutiveNoRunsChecks = 0;
      } else if (noCiConfigured || noCiTriggered) {
        // CI was definitively determined: either not configured or not triggered.
        // Keep the counter as-is (it reached the safety valve or wasn't needed).
      }
      // Check for new comments from non-bot users. At this point the AI tool
      // is not executing, so same-account non-tool comments can be trusted as
      // human feedback while known tool comments remain filtered by markers/IDs.
      const { hasNewComments, comments } = await checkForNonBotComments(owner, repo, prNumber, issueNumber, lastCheckTime, argv.verbose, quietProbe($), { trustAuthenticatedUserComments: true, reviewBots: reviewGate.options.reviewBots, countReviewBotInlineComments: !reviewGate.options.threadsEnabled }); // Issue #4081: review apps' findings count; CI bots stay ignored
      // Issue #2007: Detect issue title/description edits (user-owned feedback
      // surfaces) so the fallback resumes the AI with them. The first iteration
      // seeds the baseline and never reports a change.
      // Issue #4082: unresolved review threads, whatever their age or author (review bots included).
      const threadState = await reviewGate.checkThreads();
      const hasNewReviewThreads = threadState.fresh.length > 0;
      // Issue #4081: review apps still reviewing the head commit, and findings their summaries report.
      const botState = await reviewGate.checkReviewBots();
      const hasNewReviewBotFindings = botState.fresh.length > 0;
      const metadataCheck = await checkForIssueMetadataChanges(owner, repo, issueNumber, issueMetadataSnapshot, argv.verbose, quietProbe($), { pullRequestNumber: prNumber });
      issueMetadataSnapshot = metadataCheck.snapshot || issueMetadataSnapshot;
      const hasIssueMetadataChanges = metadataCheck.changed === true;
      const issueMetadataChanges = metadataCheck.changes || [];
      // Check for uncommitted changes using shared utility
      const hasUncommittedChanges = await checkForUncommittedChanges(tempDir, argv);

      // Issue #1442/#1466: If CI workflows exist but were not triggered for this commit,
      // log why before proceeding to the mergeable path.
      if (noCiTriggered) {
        if (workflowRunConclusions) {
          // Issue #1466: Workflow runs exist but completed without executing (action_required, cancelled, etc.)
          await log(formatAligned('ℹ️', 'CI not executed:', `Workflow runs completed with: ${workflowRunConclusions} (likely needs maintainer approval)`, 2));
        } else {
          await log(formatAligned('ℹ️', 'CI not triggered:', 'Workflows exist but no workflow runs for this commit (fork PR, paths-ignore, workflow conditions)', 2));
        }
      }
      // Issue #2119: an empty pull request is not "ready to merge". The Kotlin
      // reproduction run posted "✅ Ready to merge - No pending changes" for a
      // pull request whose net diff was empty, so merging it would have closed
      // the issue without implementing anything.
      const changeStats = await getPullRequestChangeStats({ owner, repo, prNumber, $, log });
      const isEmptyPullRequest = changeStats.measured && !changeStats.hasChanges;
      const emptyPullRequestBlocker = buildEmptyPullRequestBlocker(changeStats);
      if (isEmptyPullRequest) {
        await log(formatAligned('⚠️', 'PR is empty:', changeStats.placeholderOnly ? 'only the solver placeholder file is in the diff - not treating it as mergeable' : 'net diff contains no files - not treating it as mergeable', 2), { level: 'warning' });
      }
      // Issue #2211: defense in depth - never merge the solver's own placeholder.
      if (changeStats.placeholderSections > 0 && !placeholderCleanupAttempted) {
        placeholderCleanupAttempted = true;
        if (await revertPlaceholderBeforeMerge({ changeStats, tempDir, branchName: prBranch || branchName, argv, log, formatAligned, cleanErrorMessage })) {
          // Give the revert push a moment to register, then re-measure so the
          // merge decision is made on the post-cleanup diff.
          await interruptibleSleep(DRAFT_RECHECK_DELAY_MS);
          continue;
        }
      }
      // If PR is mergeable, no blockers, no new comments, no issue metadata
      // edits, no uncommitted changes and it actually changes something
      if (blockers.length === 0 && !hasNewComments && !hasNewReviewThreads && !hasNewReviewBotFindings && !hasIssueMetadataChanges && !hasUncommittedChanges && !isEmptyPullRequest) {
        const checkedHeadSha = ciStatus?.sha || mergeStatus?.headSha || currentHeadSha;
        if (checkedHeadSha && [currentHeadSha, mergeStatus?.headSha].some(sha => sha && sha !== checkedHeadSha)) {
          await log(formatAligned('🔄', 'PR head changed during check:', 'Checking the new commit before announcing readiness', 2));
          await interruptibleSleep(DRAFT_RECHECK_DELAY_MS);
          continue;
        }
        // Issue #4081: review apps post findings minutes after "ready for review" or a push; wait (bounded) first.
        const botWait = reviewGate.reviewBotsWait(botState, currentBackoffSeconds, MIN_CI_CHECK_INTERVAL_SECONDS);
        if (botWait) {
          await log(formatAligned('🤖', 'Waiting for review bots:', botWait.detail, 2));
          lastCheckTime = nextMonotonicCheckTime(lastCheckTime, currentTime);
          await log(`${formatAligned('⏱️', 'Next check in:', `${botWait.seconds} seconds...`, 2)}\n`);
          await interruptibleSleep(botWait.seconds * 1000);
          continue;
        }
        // Issue #4106: allow explicitly requested review time before the final decision.
        const reviewWindow = !isAutoMerge && reviewGate.reviewWindow();
        if (reviewWindow) {
          await log(formatAligned('👀', 'Review window:', `waiting up to ${reviewWindow.remainingMinutes} more minute(s) for feedback before announcing readiness`, 2));
          lastCheckTime = nextMonotonicCheckTime(lastCheckTime, currentTime);
          await interruptibleSleep(Math.min(currentBackoffSeconds * 1000, reviewWindow.remainingMs));
          continue;
        }
        // Issue #1503 (enhanced): Multi-mechanism consensus + repo-wide action check.
        // Before declaring PR mergeable, run multiple independent CI detection mechanisms
        // and require all to agree. This catches race conditions where CI starts between
        // checks or where interacting CI/CD pipelines affect mergeability.
        if (!noCiConfigured) {
          const DOUBLE_CHECK_DELAY_MS = 10000; // 10 seconds
          await log(formatAligned('🔍', 'Multi-mechanism CI consensus check:', `Waiting ${DOUBLE_CHECK_DELAY_MS / 1000}s then verifying...`, 2));
          if ((await interruptibleSleep(DOUBLE_CHECK_DELAY_MS)).interrupted && isShutdownInProgress()) continue; // Issue #4048
          // Run multi-mechanism consensus: Check Runs API + Workflow Runs API + Repo-wide actions
          const consensus = await checkCIConsensus({
            owner,
            repo,
            prNumber,
            sha: checkedHeadSha,
            // Only CI for the current HEAD gates readiness in PR-scoped monitoring.
            checkOlderCommits: false,
            waitForAllRepoActionsFlag,
            verbose: argv.verbose,
            getDetailedCIStatus,
            getWorkflowRunsForSha,
            ...stuckCiMonitor.consensusOptions({ mergeStatus }), // Issue #4048: CLEAN rule of getMergeBlockers + ghost-run detection
          });
          if (!consensus.allAgree) {
            const m = consensus.mechanisms;
            const repoLabel = m.repoActions.skipped ? 'skipped' : `${m.repoActions.count} active`;
            await log(formatAligned('🔄', 'CI mechanisms DISAGREE:', `CheckRuns=${m.checkRunsAPI.status}, WorkflowRuns=${m.workflowRunsAPI.inProgress} in-progress, RepoActions=${repoLabel}`, 2));
            if (m.checkRunsAPI.status !== 'head_changed') await stuckCiMonitor.onDisagreement(consensus, { sha: checkedHeadSha }); // Issue #4048: why, and recover stuck runs
            await log(formatAligned('⏳', 'Continuing to monitor...', 'Mechanisms must agree before declaring mergeable', 2));
            consecutiveNoRunsChecks = 0;
            lastCheckTime = currentTime;
            const actualWaitSeconds = currentBackoffSeconds;
            await log(formatAligned('⏱️', 'Next check in:', `${actualWaitSeconds} seconds...`, 2));
            await log('');
            await interruptibleSleep(actualWaitSeconds * 1000);
            continue;
          }
          await stuckCiMonitor.onAgreement(consensus); // Issue #4048: reset the streak, log why a failing check was ignored
          await log(formatAligned('✅', 'All CI mechanisms agree:', `CheckRuns=${consensus.mechanisms.checkRunsAPI.status}, WorkflowRuns=complete(${consensus.mechanisms.workflowRunsAPI.total}), RepoActions=${consensus.mechanisms.repoActions.skipped ? 'skipped' : 'clear'}`, 2));
        } else if (waitForAllRepoActionsFlag) {
          // Even with no CI configured, check repo-wide actions for absolute safety
          const repoRuns = await getAllActiveRepoRuns(owner, repo, argv.verbose);
          if (repoRuns.hasActiveRuns) {
            await log(formatAligned('⏳', 'Waiting for repo-wide actions:', `${repoRuns.count} active run(s) in repository`, 2));
            lastCheckTime = currentTime;
            const actualWaitSeconds = currentBackoffSeconds;
            await log(formatAligned('⏱️', 'Next check in:', `${actualWaitSeconds} seconds...`, 2));
            await log('');
            await interruptibleSleep(actualWaitSeconds * 1000);
            continue;
          }
        }
        await log(formatAligned('✅', 'PR IS MERGEABLE!', ''));
        // Issue #4082: threads the AI left unresolved and unmet merge prerequisites hold "Ready to merge" back.
        // Issue #4081: so do review-app findings the AI was given and did not clear.
        const holds = await reviewGate.collectHolds(threadState, botState);
        // Issue #2144: a disallowed closure or inaccessible issue blocks only the
        // *automatic* merge; the user is asked to reopen it or merge manually.
        // Issues #2306/#2395: the description can change, so its issue link and
        // every required closing reference are re-checked right before merging.
        const mergeBlockers = isAutoMerge ? [...issueMergeBlockers, ...reviewGate.holdsAsMergeBlockers(holds), await ensureIssueLinkBeforeMerge({ owner, repo, issueNumber, prNumber, argv, log }), await checkClosingReferencesBeforeMerge({ owner, repo, issueNumber, prNumber, argv })].filter(Boolean) : issueMergeBlockers;
        if (isAutoMerge && mergeBlockers.length > 0) {
          const notice = await reportAutoMergeBlockedByIssue({ owner, repo, prNumber, issueNumber, mergeBlockers, verbose: argv.verbose, attachLogWithNotice });
          return { success: false, notice, reason: mergeBlockers[0].reason, mergeBlockers, latestSessionId, latestAnthropicCost };
        }
        if (isAutoMerge) {
          // Attempt to merge the PR
          await log(formatAligned('🔀', 'Auto-merging PR...', ''));
          const deleteAfterMerge = shouldDeleteBranchAfterMerge(argv);
          if (deleteAfterMerge) {
            await log(formatAligned('', 'Branch cleanup:', 'will delete branch after successful merge', 2));
          }
          const mergeResult = await mergePullRequest(owner, repo, prNumber, { issueNumber, squash: argv.squash || false, deleteAfter: deleteAfterMerge, closedIssuePolicy: closedIssueMergePolicy(argv), requirementsReport: argv.requirementsReport, ...issueClosingOptions(argv) }, argv.verbose);

          if (mergeResult.success) {
            await log(formatAligned('🎉', 'PR MERGED SUCCESSFULLY!', ''));
            await log(formatAligned('', 'Pull request:', `#${prNumber} has been auto-merged`, 2));
            for (const line of formatIssueClosingReport(mergeResult.issueClosing)) await log(formatAligned('', 'Linked issues:', line, 2));
            // Post success comment
            try {
              // Issue #1345: Differentiate message when no CI is configured
              const ciLine = buildReadyCiLine({ noCiConfigured, noCiTriggered, workflowRunConclusions });
              // Issue #2492: no footer repeating the heading.
              const commentBody = appendIssueClosingSection(`## 🎉 ${AUTO_MERGED_MARKER}\n\nThis pull request has been automatically merged by hive-mind.\n${ciLine}`, mergeResult.issueClosing);
              await postTrackedComment({ $, owner, repo, targetNumber: prNumber, body: commentBody });
            } catch {
              // Don't fail if comment posting fails
            }
            return { success: true, reason: 'auto-merged', latestSessionId, latestAnthropicCost };
          } else {
            if (mergeResult.blocker) {
              const notice = await reportAutoMergeBlockedByIssue({ owner, repo, prNumber, issueNumber, mergeBlockers: [mergeResult.blocker], verbose: argv.verbose, attachLogWithNotice });
              return { success: false, notice, reason: mergeResult.category, mergeBlockers: [mergeResult.blocker], latestSessionId, latestAnthropicCost };
            }
            // Issue #2182: an unclassified merge failure used to be logged as
            // "Will continue monitoring..." and retried every 120 seconds
            // forever (5384 identical failures in the reported run). Classify
            // it: self-heal what we can, stop on terminal causes, and cap the
            // number of consecutive failures for everything else.
            const decision = await resolveMergeFailure({ error: mergeResult.error, owner, repo, prNumber, $, log, formatAligned, reportError, reportAutomationStop, verbose: argv.verbose, state: guardState });
            if (decision.action === 'stop') {
              return { success: false, reason: decision.reason, error: mergeResult.error, latestSessionId, latestAnthropicCost };
            }
            if (decision.action === 'retry') {
              lastCheckTime = currentTime;
              await interruptibleSleep(DRAFT_RECHECK_DELAY_MS);
              continue;
            }

            await log(formatAligned('', 'Will continue monitoring...', '', 2));
          }
        } else {
          await log(formatAligned('', holds.length > 0 ? `PR is ready for review, blocked by: ${holds.map(h => h.message).join(' ')}` : 'PR is ready to be merged manually', '', 2));
          // Issues #1371/#1567/#4082: "Ready to merge" (or "Ready for review — blocked by …"), deduplicated in memory and on the PR.
          const ciLine = buildReadyCiLine({ noCiConfigured, noCiTriggered, workflowRunConclusions });
          const status = await postReadyStatusComment({ $, owner, repo, prNumber, holds, ciLine, issueMergeBlockers, state: readyCommentState, verbose: argv.verbose, log, formatAligned, checkForExistingComment, postTrackedComment });
          if (status === 'failed') {
            await log(formatAligned('⚠️', 'Readiness status not confirmed:', 'Check the pull request comments and GitHub API access', 2), { level: 'warning' });
            return { success: false, reason: 'ready_status_publish_failed', latestSessionId, latestAnthropicCost };
          }
          return holds.length > 0 ? { success: true, reason: 'ready_for_review_blocked', holds, latestSessionId, latestAnthropicCost } : { success: true, reason: 'mergeable', latestSessionId, latestAnthropicCost };
        }
      }
      // Determine if we need to restart
      let shouldRestart = false;
      let restartReason = '';
      let feedbackLines = [];
      // Reason 1: New comments from non-bot users
      if (hasNewComments) {
        shouldRestart = true;
        restartReason = `New comment(s) from non-bot user(s): ${comments.map(c => c.user?.login).join(', ')}`;
        feedbackLines.push(promptText('prompt.templates.solve-auto-merge.watchUntilMergeable.text1'));
        for (const comment of comments) {
          feedbackLines.push(`  - ${comment.user?.login}: "${comment.body?.substring(0, 100)}${comment.body?.length > 100 ? '...' : ''}"`);
        }
        feedbackLines.push('');
        feedbackLines.push(promptText('prompt.templates.solve-auto-merge.watchUntilMergeable.text2'));
      }

      // Reason 1d (#4082): review threads the AI has not been given yet; 1e (#4081): review-app findings for the head commit.
      for (const reviewReason of reviewGate.restartReasons(threadState, botState)) {
        shouldRestart = true;
        restartReason = restartReason ? `${restartReason}; ${reviewReason}` : reviewReason;
      }
      // Issue #2119: Reason 1a: the pull request does not change anything yet.
      if (isEmptyPullRequest) {
        shouldRestart = true;
        restartReason = restartReason ? `${restartReason}; ${emptyPullRequestBlocker}` : emptyPullRequestBlocker;
        feedbackLines.push(promptText('prompt.templates.solve-auto-merge.watchUntilMergeable.text3', { emptyPullRequestBlocker: String(emptyPullRequestBlocker) }));
        feedbackLines.push('');
        feedbackLines.push(promptText('prompt.templates.solve-auto-merge.watchUntilMergeable.text4'));
      }
      // Issue #2312: Reason 1c: the last working session left the draft on purpose
      // (the empty diff is already reported above).
      if (deliberateDraft && !(deliberateDraft.kind === 'no_changes' && isEmptyPullRequest)) {
        const draftFeedback = buildDeliberateDraftFeedback(deliberateDraft);
        shouldRestart = true;
        restartReason = restartReason ? `${restartReason}; ${draftFeedback.restartReason}` : draftFeedback.restartReason;
        feedbackLines.push(...draftFeedback.feedbackLines);
      }
      // Issue #2007: Reason 1b: Issue title/description edited by the user.
      if (hasIssueMetadataChanges) {
        shouldRestart = true;
        const changedFields = issueMetadataChanges.map(c => (c.field === 'title' ? 'title' : 'description')).join(' and ');
        restartReason = restartReason ? `${restartReason}; Issue ${changedFields} edited` : `Issue ${changedFields} edited`;
        feedbackLines.push(promptText('prompt.templates.solve-auto-merge.watchUntilMergeable.text5', { changedFields: String(changedFields) }));
        for (const change of issueMetadataChanges) {
          const label = change.field === 'title' ? 'Issue title' : 'Issue description';
          const updated = String(change.to ?? '');
          feedbackLines.push(promptText('prompt.templates.solve-auto-merge.watchUntilMergeable.text6', { label: String(label), value2: String(updated.substring(0, 200)), value3: String(updated.length > 200 ? '...' : '') }));
        }
        feedbackLines.push('');
        feedbackLines.push(promptText('prompt.templates.solve-auto-merge.watchUntilMergeable.text7'));
      }
      // Issue #1314: a billing limit is checked before regular CI failures,
      // because it needs a human, not an AI restart.
      const billingBlocker = blockers.find(b => b.type === 'billing_limit');
      if (billingBlocker) {
        const billing = await handleBillingLimitBlocker({ blocker: billingBlocker, owner, repo, prNumber, $, log, formatAligned, postComment: postTrackedComment, reportError, backoffSeconds: currentBackoffSeconds, verbose: argv.verbose });
        currentBackoffSeconds = billing.backoffSeconds;
        if (billing.stopped) return { success: false, reason: 'billing_limit', latestSessionId, latestAnthropicCost };
      }
      // Issue #1314: Handle cancelled CI/CD checks - re-trigger them instead of restarting AI
      // Cancelled checks (e.g., manually cancelled, cancelled by another workflow) should be
      // re-triggered automatically. We should NOT restart the AI for these.
      const cancelledBlocker = blockers.find(b => b.type === 'ci_cancelled');
      // Issue #1952: When a genuine CI failure coexists with cancelled checks, the result is a
      // failure ("if we still have other fails in the CI/CD checks - it is fail"). Defer to the
      // ci_failure path (which restarts the AI) instead of attempting a re-trigger and then
      // stopping for human review — the latter posted a misleading "Cancelled CI/CD Requires
      // Review" comment even though real failures needed fixing.
      const ciFailureBlocker = blockers.find(b => b.type === 'ci_failure');
      if (cancelledBlocker && !billingBlocker && !ciFailureBlocker) {
        await log('');
        await log(formatAligned('🔄', 'CANCELLED CI/CD CHECKS DETECTED', ''));
        await log(formatAligned('', 'Cancelled checks:', (cancelledBlocker.details || []).join(', '), 2));

        // Attempt to re-trigger the cancelled/stale workflow runs
        const sha = cancelledBlocker.sha;
        let runs = [];
        let retriggerable = [];
        let rerunTriggered = false;
        let rerunAttempted = false;
        const rerunFailures = [];
        if (sha) {
          runs = await getWorkflowRunsForSha(owner, repo, sha, argv.verbose);
          retriggerable = getRetriggerableWorkflowRuns(runs);
          if (retriggerable.length === 0) {
            await log(formatAligned('', '⚠️  No cancelled/stale workflow run found for this SHA', '', 2));
            rerunFailures.push({
              error: 'No cancelled/stale workflow run was found for this commit SHA.',
            });
          }
          for (const run of retriggerable) {
            await log(formatAligned('', `Re-triggering workflow "${run.name}" (${run.id})...`, '', 2));
            rerunAttempted = true;
            const rerunResult = await rerunWorkflowRun(owner, repo, run.id, argv.verbose);
            if (rerunResult.success) {
              await log(formatAligned('', `✅ Re-triggered: ${run.name}`, '', 2));
              rerunTriggered = true;
            } else {
              await log(formatAligned('', `⚠️  Could not re-trigger ${run.name}: ${rerunResult.error}`, '', 2));
              rerunFailures.push({ run, error: rerunResult.error });
            }
          }
          if (rerunTriggered) {
            await log(formatAligned('⏳', 'Waiting for re-triggered CI to complete...', '', 2));
            // Don't restart AI - just wait for re-triggered jobs to complete
            // The next iteration of the loop will check the new status
          }
        } else {
          await log(formatAligned('', '⚠️  Cancelled CI blocker did not include a commit SHA', '', 2));
          rerunFailures.push({
            error: 'Cancelled CI blocker did not include a commit SHA, so automatic workflow re-run could not identify the run.',
          });
        }
        if (shouldStopForCancelledCIReview({ retriggerableRuns: retriggerable, rerunTriggered, rerunFailures })) {
          await log(formatAligned('🛑', 'CANCELLED CI/CD NEEDS HUMAN REVIEW', 'Automatic re-run could not be started'));
          try {
            const commentBody = buildCancelledCIReviewComment({
              blocker: cancelledBlocker,
              runs,
              rerunFailures,
              rerunAttempted,
              sha,
            });
            await postTrackedComment({ $, owner, repo, targetNumber: prNumber, body: commentBody });
            await log(formatAligned('', '💬 Posted cancelled CI review notification to PR', '', 2));
          } catch (commentError) {
            reportError(commentError, {
              context: 'post_cancelled_ci_review_comment',
              owner,
              repo,
              prNumber,
              operation: 'comment_on_pr',
            });
            await log(formatAligned('', '⚠️  Could not post cancelled CI review comment to PR', '', 2));
          }
          return { success: false, reason: 'ci_cancelled_requires_review', latestSessionId, latestAnthropicCost };
        }
        // Don't set shouldRestart for cancelled checks - wait for re-triggered jobs instead
      }

      // Reason 2: CI failures (only if NOT a billing limit issue and NOT just cancelled)
      // Only restart AI when we have genuine code failures (real feedback to act on)
      const externalReviewLimitBlocker = blockers.find(b => b.type === 'external_review_limit');
      // Issue #1952: Reuse the ci_failure blocker resolved above so cancelled+failure mixes
      // take the restart path rather than the cancelled-review path.
      const ciBlocker = ciFailureBlocker;
      const codacy = ciBlocker?.checks?.some(isCodacy);
      const hasMergeConflictBlocker = blockers.some(b => b.type === 'not_mergeable' && b.message?.includes('conflicts'));
      if (externalReviewLimitBlocker && !ciBlocker && !billingBlocker && !cancelledBlocker && !hasNewComments && !hasIssueMetadataChanges && !hasUncommittedChanges && !hasMergeConflictBlocker) {
        await log('');
        await log(formatAligned('🟡', 'READY FOR REVIEW', 'External review quota/credit limit requires human decision'));
        for (const detail of externalReviewLimitBlocker.details || []) {
          await log(formatAligned('', 'Check not executed:', detail, 2));
        }
        await log(formatAligned('', 'Action:', 'Stopping auto-restart without starting another AI session', 2));
        try {
          // Issue #4082: the trailing newline keeps "## 🟡 Ready for review — blocked by …" (review gate) from counting as this comment.
          const commentSignature = `## 🟡 ${READY_FOR_REVIEW_MARKER}\n`;
          const hasExistingReadyForReviewComment = await checkForExistingComment(owner, repo, prNumber, commentSignature, argv.verbose);
          if (hasExistingReadyForReviewComment) {
            await log(formatAligned('', `Skipping duplicate "${READY_FOR_REVIEW_MARKER}" comment (already posted by another process)`, '', 2));
          } else {
            const commentBody = buildReadyForReviewComment({
              blocker: externalReviewLimitBlocker,
              ciStatus,
            });
            await postTrackedComment({ $, owner, repo, targetNumber: prNumber, body: commentBody });
            await log(formatAligned('', '💬 Posted ready-for-review notification to PR', '', 2));
          }
        } catch (commentError) {
          reportError(commentError, {
            context: 'post_external_review_limit_comment',
            owner,
            repo,
            prNumber,
            operation: 'comment_on_pr',
          });
          await log(formatAligned('', '⚠️  Could not post ready-for-review comment to PR', '', 2));
        }
        return { success: false, reason: 'external_review_limit', latestSessionId, latestAnthropicCost };
      }
      const preExistingCi = ciBlocker && !billingBlocker ? await detectPreExistingCiFailures({ owner, repo, prNumber, failingChecks: ciBlocker.details, $, log }) : null;
      if (ciBlocker && !billingBlocker) {
        shouldRestart = true;
        restartReason = restartReason ? `${restartReason}; CI failures` : 'CI failures detected';
        feedbackLines.push(promptText('prompt.templates.solve-auto-merge.watchUntilMergeable.text8'));
        // Issue #1690: surface the blocker message (e.g. "CI/CD workflow file is invalid — no jobs were instantiated") even without check-runs.
        if (ciBlocker.message && ciBlocker.message !== 'CI/CD checks are failing') {
          feedbackLines.push(`  ${ciBlocker.message}`);
        }
        for (const check of ciBlocker.details) feedbackLines.push(`  - ${check}`);
        feedbackLines.push('', promptText('prompt.templates.solve-auto-merge.watchUntilMergeable.text9'));
        feedbackLines.push(...buildCiFailureGuidance(), ...buildPreExistingCiFeedback(preExistingCi)); // Issue #2839: pre-existing failures block the merge too
      }
      // Reason 3: Merge conflicts or other merge issues
      const mergeBlocker = blockers.find(b => b.type === 'not_mergeable');
      if (mergeBlocker && mergeBlocker.message.includes('conflicts')) {
        shouldRestart = true;
        restartReason = restartReason ? `${restartReason}; Merge conflicts` : 'Merge conflicts detected';
        feedbackLines.push(promptText('prompt.templates.solve-auto-merge.watchUntilMergeable.text10'));
        feedbackLines.push(`  ${mergeBlocker.message}`);
        feedbackLines.push('');
        feedbackLines.push(promptText('prompt.templates.solve-auto-merge.watchUntilMergeable.text11'));
      }
      // Reason 4: Uncommitted changes
      if (hasUncommittedChanges) {
        shouldRestart = true;
        restartReason = restartReason ? `${restartReason}; Uncommitted changes` : 'Uncommitted changes detected';
        // Get uncommitted changes for display using shared utility
        const changes = await getUncommittedChangesDetails(tempDir);
        // Issue #2313: the exact `git status --porcelain` output and the commit / ignore / delete instruction.
        feedbackLines.push(...buildUncommittedChangesFeedback(changes));
      }
      if (shouldRestart) {
        const head = ciStatus?.sha;
        const refreshHead = async () => {
          const fresh = await checkGitHubTerminalState({ argv, log, owner, repo, issueNumber, prNumber, sourceBranchName: prBranch || branchName, commandRunner: quietProbe($) });
          return fresh.terminal || fresh.data?.pr?.head?.sha !== head;
        };
        if (codacy) {
          if (!head || head !== currentHeadSha) return await stopWatch('ci_head_unknown', 'Cannot verify the current head for the Codacy check.');
          if (codacyAttempts.has(head)) return await stopWatch('quality_gate_unresolved', 'Codacy still requires action. Review the current findings on the pull request.', codacyFeedback({ owner, repo, prNumber }));
        }
        // Issue #2119: the run-wide budget is exhausted (maybe by the watch loop): fail and
        // auto-commit through the shared exhaustion path, so every loop reports it the same way.
        if (hasExhaustedAutoRestartBudget()) {
          const exhaustion = await failOnAutoRestartBudgetExhausted({
            owner,
            repo,
            prNumber,
            tempDir,
            branchName: prBranch || branchName,
            $,
            log,
            formatAligned,
            blocker: restartReason,
            subsystem: 'auto-restart-until-mergeable',
            ciBlocker: !billingBlocker ? ciBlocker : null,
            ciHeadSha: ciStatus?.sha,
          });
          return { success: false, reason: exhaustion.reason, latestSessionId, latestAnthropicCost };
        }

        // Issue #2247 (H3): the previous session ended like the one before it - same working tree,
        // same commit (#2839: not the message, which models paraphrase). Stop rather than buy it again.
        // Issue #2839: a human comment or issue edit is new work even when the last session changed nothing.
        // Issue #4082: every unresolved thread goes with any restart; the gate then treats them as reported.
        feedbackLines.push(...reviewGate.restartFeedback(threadState.all));
        // Issue #4081: review-app findings for the head commit (comments already quoted above are not repeated).
        feedbackLines.push(...reviewGate.restartReviewBotFeedback(botState.findings, hasNewComments ? comments.map(comment => comment.id) : []));
        reviewGate.resetReviewWindow();
        const stall = hasNewComments || hasIssueMetadataChanges || hasNewReviewThreads || hasNewReviewBotFindings ? null : await stopWhenSessionRepeated({ owner, repo, prNumber, tempDir, branchName: prBranch || branchName, $, log, formatAligned, mode: 'auto-restart-until-mergeable', verbose: argv.verbose });
        if (stall) return { success: false, reason: stall.reason, latestSessionId, latestAnthropicCost };
        // Issue #2293: which checks failed (with run URLs), who commented or edited what, and whether the same checks failed again.
        const restartEvidence = collectRestartEvidence({ comments: hasNewComments ? comments : [], issueNumber, issueChanges: hasIssueMetadataChanges ? issueMetadataChanges : [], ciBlocker: ciBlocker && !billingBlocker ? ciBlocker : null, tracker: ciRepeatTracker });
        feedbackLines.push(...restartEvidence.feedback);
        if (restartEvidence.stop) {
          const stop = await failOnRepeatedCiFailure({ owner, repo, prNumber, tempDir, branchName: prBranch || branchName, $, log, formatAligned, evidence: restartEvidence.lines, occurrences: restartEvidence.identicalCiFailures, mode: 'auto-restart-until-mergeable', remainingIterations: getRemainingAutoRestartIterations(), verbose: argv.verbose });
          return { success: false, reason: stop.reason, latestSessionId, latestAnthropicCost };
        }

        // Add standard instructions for auto-restart-until-mergeable mode using shared utility
        feedbackLines.push(...buildAutoRestartInstructions());
        // Get PR merge state status
        await recheckForkSession({ argv, owner, repo, prNumber, $, log });
        const prStateResult = await quietProbe($)`gh api repos/${owner}/${repo}/pulls/${prNumber} --jq '.mergeStateStatus'`;
        const mergeStateStatus = prStateResult.code === 0 ? prStateResult.stdout.toString().trim() : null;
        // Issue #1572: Sync clean local branches with remote before restarting to avoid push failures.
        // Issue #1664: Do not run git pull over an unfinished merge or other uncommitted state.
        // The tool must see that state and either commit, continue, abort, or otherwise resolve it.
        const effectiveBranch = prBranch || branchName;
        if (shouldSyncBeforeRestart({ hasUncommittedChanges })) {
          const pullResult = await $({ cwd: tempDir })`git pull origin ${effectiveBranch} 2>&1`;
          if (pullResult.code === 0) {
            await log(formatAligned('🔄', 'Synced:', `Local branch ${effectiveBranch} updated from remote`));
          } else {
            const pullOutput = `${pullResult.stdout?.toString() || ''}${pullResult.stderr?.toString() || ''}`.trim() || 'no output';
            const pullLeftLocalChanges = await checkForUncommittedChanges(tempDir, argv);
            if (pullLeftLocalChanges && /CONFLICT|MERGE_HEAD|unmerged|Automatic merge failed|not concluded your merge/i.test(pullOutput)) {
              await log(formatAligned('⚠️', 'Sync produced merge state:', 'Proceeding with AI restart to resolve it', 2));
              feedbackLines.push('');
              feedbackLines.push(promptText('prompt.templates.solve-auto-merge.watchUntilMergeable.text12'));
              feedbackLines.push(pullOutput);
              feedbackLines.push('');
              feedbackLines.push(promptText('prompt.templates.solve-auto-merge.watchUntilMergeable.text13'));
            } else {
              throw new Error(`git pull failed (code ${pullResult.code}): ${pullOutput}`);
            }
          }
        } else {
          await log(formatAligned('↪️', 'Skipping branch sync:', 'Local uncommitted/merge state must be resolved by the AI session', 2));
        }
        if (codacy) {
          if (await refreshHead()) continue;
          codacyAttempts.add(head);
          feedbackLines = codacyFeedback({ owner, repo, prNumber });
          await log('Codacy requires action. Findings have not been retrieved by the controller. ' + feedbackLines[0]);
        }
        // Issue #1323: Increment restart count only when a tool execution is about to start.
        // Issue #2119: claim it from the run-wide shared budget.
        const restartCount = consumeAutoRestartIteration();
        await log(formatAligned('🔄', 'RESTART TRIGGERED:', restartReason));
        for (const line of restartEvidence.lines) await log(formatAligned('', 'Evidence:', line, 2));
        await log(formatAligned('', 'Restart iteration:', formatAutoRestartLabel(restartCount), 2));
        await log('');
        // Post a comment to PR about the restart after preflight succeeds, so every
        // posted restart notification corresponds to an actual tool session.
        try {
          // Issue #2119: the same `N/M` heading the uncommitted-changes loop posts.
          // "triggered (iteration N)" hid the limit and made one auto-restart
          // system look like two.
          // Issue #2492: the `N/M` heading already states the limit, so the footer
          // that repeated it is gone.
          const commentBody = buildAutoRestartComment({ label: formatAutoRestartLabel(restartCount), reason: formatReasonWithEvidence(restartReason, restartEvidence) });
          // Issue #1625: Track so this doesn't falsely count as an AI-authored comment
          await postTrackedComment({ $, owner, repo, targetNumber: prNumber, body: commentBody });
          await log(formatAligned('', '💬 Posted auto-restart notification to PR', '', 2));
        } catch (commentError) {
          reportError(commentError, {
            context: 'post_auto_restart_comment',
            owner,
            repo,
            prNumber,
            operation: 'comment_on_pr',
          });
          await log(formatAligned('', '⚠️  Could not post comment to PR', '', 2));
        }
        // Execute the AI tool using shared utility
        await log(formatAligned('🔄', 'Restarting:', `Running ${argv.tool.toUpperCase()} to address issues...`));
        // Issue #1728: Scope the AI-comment check that gates --auto-attach-solution-summary
        // to comments posted during *this* iteration only, not across the whole watch loop.
        const iterationStartTime = new Date();

        const logStart = argv.attachLogs || argv['attach-logs'] ? (await captureAttemptLog(getLogFile()))?.end : 0;
        let toolResult = await executeToolIteration({
          forkAccessChecked: true,
          codacy,
          issueUrl,
          owner,
          repo,
          issueNumber,
          prNumber,
          branchName: prBranch || branchName,
          tempDir,
          mergeStateStatus,
          feedbackLines,
          argv: codacy && (latestSessionId || params.initialSessionId) ? { ...argv, resume: latestSessionId || params.initialSessionId } : argv,
        });
        let limitContinuation = null;
        if (!toolResult.success) {
          // Issue #1356: Check for usage limit errors FIRST (most specific)
          // Issue #1570: Post the expected resume time before waiting.
          while (isUsageLimitReached(toolResult)) {
            const resetTime = toolResult.limitResetTime;
            const note = preservationNote(await commitUncommittedChangesOnCriticalError({ tempDir, branchName: effectiveBranch, $, log, reason: 'usage limit reached' }));
            if (argv.tool === 'antigravity' && !resetTime) {
              await reportAutomationStop({ $, owner, repo, targetNumber: prNumber, reason: 'usage_limit_reset_unknown', mode: 'auto-restart-until-mergeable', details: note ? [note] : [], verbose: argv.verbose, log });
              recordLoopToolFailure({ reason: 'usage_limit_reset_unknown', mode: 'auto-restart-until-mergeable', message: 'Antigravity reported quota exhaustion without a reset time' });
              return { success: false, reason: 'usage_limit_reset_unknown', latestSessionId: toolResult.sessionId || latestSessionId, latestAnthropicCost };
            }
            if (hasReachedAutoIterationLimit(limitResumeCount, maxAutoResumeIterations)) {
              await log('');
              await log(formatAligned('⚠️', 'AUTO-RESUME LIMIT REACHED', `Stopping after ${limitResumeCount} limit-reset continuation${limitResumeCount !== 1 ? 's' : ''}`));
              await log(formatAligned('', 'Configured limit:', formatAutoIterationLimit(maxAutoResumeIterations), 2));
              await log('');
              // Issue #2144: publish why the automation stopped.
              await reportAutomationStop({ $, owner, repo, targetNumber: prNumber, reason: 'auto_resume_limit_reached', mode: 'auto-restart-until-mergeable', details: note ? [note] : [], message: `Stopped after ${limitResumeCount} usage-limit continuation${limitResumeCount !== 1 ? 's' : ''} (limit: ${formatAutoIterationLimit(maxAutoResumeIterations)}).`, verbose: argv.verbose, log });
              return { success: false, reason: 'auto_resume_limit_reached', latestSessionId, latestAnthropicCost };
            }
            limitResumeCount++;
            const resumeSessionId = argv.autoRestartOnLimitReset ? null : toolResult.sessionId;
            const continuation = resumeSessionId ? 'resume' : 'restart';
            const baseWaitMs = resetTime ? calculateWaitTime(resetTime, toolResult.limitTimezone || null) : 0;
            const resumeAt = await announceUsageLimitWait({ resetTime, baseWaitMs, bufferMs: limitReset.bufferMs, maxJitterMs: limitReset.jitterMs, limitResumeCount, maxAutoResumeIterations, resumeSessionId, log, formatAligned });
            // Issue #1570: Post a GitHub comment to notify the user about the usage limit delay.
            // This follows the same pattern as lib/github/solve/watch.mjs to ensure consistent user experience.
            const shouldAttachLogs = argv.attachLogs || argv['attach-logs'];
            if (prNumber && shouldAttachLogs) {
              try {
                const logFile = getLogFile();
                if (logFile) {
                  await attachLogToGitHub({
                    logFile,
                    targetType: 'pr',
                    targetNumber: prNumber,
                    owner,
                    repo,
                    $,
                    log,
                    sanitizeLogContent,
                    verbose: argv.verbose,
                    sessionId: resumeSessionId || latestSessionId,
                    tempDir,
                    anthropicTotalCostUSD: toolResult.anthropicTotalCostUSD || latestAnthropicCost,
                    isUsageLimit: true,
                    leadingSection: note,
                    limitResetTime: resetTime,
                    toolName: getToolDisplayName(argv.tool),
                    isAutoResumeEnabled: true,
                    autoResumeMode: continuation,
                    argv,
                    requestedModel: argv.originalModel || argv.model,
                    tool: argv.tool || 'claude',
                    publicPricingEstimate: toolResult.publicPricingEstimate,
                    pricingInfo: toolResult.pricingInfo,
                    resultModelUsage: toolResult.resultModelUsage || null,
                  });
                  await log(formatAligned('', '✅ Usage limit comment posted to PR', '', 2));
                }
              } catch (commentError) {
                reportError(commentError, {
                  context: 'attach_usage_limit_comment_auto_restart',
                  prNumber,
                  owner,
                  repo,
                  operation: 'usage_limit_comment',
                });
                await log(formatAligned('', `⚠️  Usage limit comment upload error: ${cleanErrorMessage(commentError)}`, '', 2));
              }
            }
            const waitingSince = Date.now();
            const { emitSolveProgress } = await import('../../cli/solve/progress.mjs');
            const verifyAccess = argv.tool === 'codex';
            emitSolveProgress({ phase: verifyAccess ? 'verifying' : 'waiting-limits', provider: argv.tool, since: new Date(waitingSince).toISOString(), reason: 'usage-limit', resetAt: resetTime ? new Date(waitingSince + baseWaitMs).toISOString() : undefined, nextCheck: new Date(verifyAccess ? Math.min(resumeAt, waitingSince + 60000) : resumeAt).toISOString() });
            if (verifyAccess) {
              const { waitForCodexAccess } = await import('../../../codex-state/limit-recovery.mjs');
              const decision = await waitForCodexAccess({ sessionId: toolResult.sessionId, iteration: Number(argv.autoResumeIteration || 0) + limitResumeCount, waitMs: baseWaitMs, resetKnown: Boolean(resetTime), log });
              if (decision !== 'resume') return { success: false, reason: 'usage_limit_' + decision, latestSessionId, latestAnthropicCost };
            } else await interruptibleSleep(Math.max(0, resumeAt - waitingSince));
            if (argv.tool === 'antigravity') watchProgress.excludeWait(Math.max(0, Date.now() - waitingSince));
            await parkIfShuttingDown(log);
            await log(formatAligned('✅', 'Usage limit wait complete', resumeSessionId ? 'Resuming session...' : 'Restarting session...'));
            await log('');

            // Resume the session: execute with --resume <sessionId> and a "Continue" prompt
            // This preserves context and the system message from the original session
            if (resumeSessionId || argv.tool === 'antigravity' || argv.autoRestartOnLimitReset) {
              // Issue #2148: this continuation stays in the same Claude session,
              // but it does not pass through the top-level startWorkSession path.
              if (codacy && (await refreshHead())) continue monitoring;
              // Publish the existing auto-resume marker at the real boundary.
              await recheckForkSession({ argv, owner, repo, prNumber, $, log });
              await postWorkSessionStartComment({
                owner,
                repo,
                prNumber,
                $,
                log,
                formatAligned,
                sessionType: resumeSessionId ? SESSION_TYPES.AUTO_RESUME : SESSION_TYPES.AUTO_RESTART,
                argv,
              });
              emitSolveProgress({ phase: 'resuming', provider: argv.tool, reason: verifyAccess ? 'verified-access' : 'reset-timer' });
              const resumeArgv = { ...argv, resume: resumeSessionId };
              const resumeResult = await executeToolIteration({
                forkAccessChecked: true,
                codacy,
                issueUrl,
                owner,
                repo,
                issueNumber,
                prNumber,
                branchName: prBranch || branchName,
                tempDir,
                mergeStateStatus,
                feedbackLines: !codacy && resumeSessionId ? [promptText('prompt.templates.feedback.continue')] : feedbackLines,
                argv: resumeArgv,
              });
              if (resumeResult.success) {
                // Issue #2148: feed the resumed result into the same success
                // path as every other iteration. That path publishes the
                // summary and log, verifies the issue link, and tracks comments.
                toolResult = resumeResult;
                limitContinuation = continuation;
                await log(formatAligned('✅', `${argv.tool.toUpperCase()} ${continuation} completed:`, 'Checking if PR is now mergeable...'));
              } else if (isUsageLimitReached(resumeResult)) {
                toolResult = resumeResult;
                continue;
              } else {
                // Resume failed for a non-limit reason — stop the loop
                await log('');
                await log(formatAligned('❌', `${argv.tool.toUpperCase()} RESUME FAILED`, ''));
                // Issue #1845: surface the core error in the terminal, not just in the GitHub log.
                await log(formatAligned('', 'Error details:', extractToolErrorCore({ toolResult: resumeResult }) || 'Unknown error', 2));
                await log(formatAligned('', 'Action:', 'Stopping auto-restart — tool execution failed after limit reset', 2));
                // Issue #1439: Attach failure log before stopping, so user can see what happened
                const shouldAttachLogsOnResumeFail = argv.attachLogs || argv['attach-logs'];
                // Issue #2301: the stop comment must not point to a log that failed to upload.
                const resumeNote = await preserveFailedIteration({ tempDir, branchName: effectiveBranch, $, log, reason: 'tool failure after limit reset' });
                let resumeFailLogAttached = null;
                let resumeFailureReported = false; // Issue #4087: a "Solution Draft Failed" comment reached the PR
                if (prNumber && shouldAttachLogsOnResumeFail) {
                  resumeFailLogAttached = false;
                  try {
                    const logFile = getLogFile();
                    if (logFile) {
                      resumeFailLogAttached = await attachLogToGitHub({
                        logFile,
                        targetType: 'pr',
                        targetNumber: prNumber,
                        owner,
                        repo,
                        $,
                        log,
                        sanitizeLogContent,
                        verbose: argv.verbose,
                        errorMessage: [`${formatToolExecutionFailure({ tool: argv.tool, toolResult: resumeResult })} after limit reset`, resumeNote].filter(Boolean).join('\n\n'),
                        sessionId: latestSessionId,
                        tempDir,
                        argv,
                        requestedModel: argv.originalModel || argv.model,
                        tool: argv.tool || 'claude',
                      });
                      resumeFailureReported = getLastLogAttachOutcome().failureCommentPosted;
                    }
                  } catch (logUploadError) {
                    reportError(logUploadError, { context: 'attach_auto_restart_failure_log', prNumber, owner, repo, operation: 'upload_failure_log' });
                    await log(formatAligned('', `⚠️  Failure log upload error: ${cleanErrorMessage(logUploadError)}`, '', 2));
                  }
                }
                await reportAutomationStop({ $, owner, repo, targetNumber: prNumber, reason: 'tool_failure_after_resume', details: resumeNote ? [resumeNote] : [], mode: 'auto-restart-until-mergeable', message: extractToolErrorCore({ toolResult: resumeResult }) || formatToolExecutionFailure({ tool: argv.tool, toolResult: resumeResult }), verbose: argv.verbose, log, logAttached: resumeFailLogAttached, failureReported: resumeFailureReported });
                recordLoopToolFailure({ reason: 'tool_failure_after_resume', mode: 'auto-restart-until-mergeable', message: extractToolErrorCore({ toolResult: resumeResult }) || formatToolExecutionFailure({ tool: argv.tool, toolResult: resumeResult }) });
                return { success: false, reason: 'tool_failure_after_resume', latestSessionId, latestAnthropicCost };
              }
            } else {
              // No session ID available — cannot resume, restart fresh in next iteration
              await log(formatAligned('⚠️', 'No session ID for resume', 'Will restart fresh in next check cycle', 2));
            }
            break;
          }
          if (isUsageLimitReached(toolResult)) {
            lastCheckTime = new Date();
            continue;
          }
          // Issue #2408: a tool killed by SIGKILL (exit 137, OOM) resumes its own session in-process.
          // Issue #2498: once the pull request is merged nothing is recovered; the next pass sees the merge and finishes.
          let toolKillWorkDone = false;
          if (!toolResult.success) ({ toolResult, attemptsUsed: toolKillResumeCount, workDone: toolKillWorkDone } = await resumeAfterToolKill({ tempDir, getLogFile, logStart, attachLog: options => attachLogToGitHub({ $, log, sanitizeLogContent, ...options }), toolResult, attemptsUsed: toolKillResumeCount, argv, runIteration: next => executeToolIteration({ codacy, issueUrl, owner, repo, issueNumber, prNumber, branchName: prBranch || branchName, tempDir, mergeStateStatus, feedbackLines: next.feedbackLines, argv: next.argv }), $, owner, repo, prNumber, log, isWorkDone: () => checkPRMerged(owner, repo, prNumber) }));
          if (toolKillWorkDone) {
            lastCheckTime = new Date();
            continue;
          }
          // Issue #2395: a session the repeated-tool-call breaker ended is not a tool
          // failure — attach its log and continue with feedback (agent#323).
          if (isRestartWithFeedback(toolResult)) {
            await reportSessionStoppedForFeedback({ toolResult, argv, restartLabel: formatAutoRestartLabel(restartCount), prNumber, owner, repo, $, log, formatAligned, getLogFile, attachLogToGitHub, sanitizeLogContent, formatToolExecutionFailure, reportError, cleanErrorMessage, latestSessionId, tempDir });
            lastCheckTime = new Date();
            continue;
          }
          // Any other failure (not usage limit): stop the auto-restart loop
          // Per reviewer feedback: non-limit failures should fail and stop attempts
          if (!toolResult.success) {
            await log('');
            await log(formatAligned('❌', `${argv.tool.toUpperCase()} EXECUTION FAILED`, ''));
            // Issue #1845: surface the core error in the terminal, not just in the GitHub log.
            await log(formatAligned('', 'Error details:', extractToolErrorCore({ toolResult }) || 'Unknown error', 2));
            await log(formatAligned('', 'Action:', 'Stopping auto-restart — tool execution failed', 2));
            // Issue #1439: Attach failure log before stopping, so user can see what happened
            const shouldAttachLogsOnFail = argv.attachLogs || argv['attach-logs'];
            // Issue #2301: the stop comment must not point to a log that failed to upload.
            const failureNote = await preserveFailedIteration({ tempDir, branchName: effectiveBranch, $, log, reason: 'tool failure' });
            let failLogAttached = null;
            let failureReported = false; // Issue #4087: a "Solution Draft Failed" comment reached the PR
            if (prNumber && shouldAttachLogsOnFail) {
              failLogAttached = false;
              try {
                const logFile = getLogFile();
                if (logFile) {
                  failLogAttached = await attachLogToGitHub({ logFile, targetType: 'pr', targetNumber: prNumber, owner, repo, $, log, sanitizeLogContent, verbose: argv.verbose, errorMessage: [formatToolExecutionFailure({ tool: argv.tool, toolResult }), failureNote].filter(Boolean).join('\n\n'), sessionId: toolResult.sessionId || latestSessionId, tempDir, argv, requestedModel: argv.originalModel || argv.model, tool: argv.tool || 'claude' });
                  failureReported = getLastLogAttachOutcome().failureCommentPosted;
                }
              } catch (logUploadError) {
                reportError(logUploadError, { context: 'attach_auto_restart_failure_log', prNumber, owner, repo, operation: 'upload_failure_log' });
                await log(formatAligned('', `⚠️  Failure log upload error: ${cleanErrorMessage(logUploadError)}`, '', 2));
              }
            }
            await reportAutomationStop({ $, owner, repo, targetNumber: prNumber, reason: 'tool_failure', details: failureNote ? [failureNote] : [], mode: 'auto-restart-until-mergeable', message: extractToolErrorCore({ toolResult }) || formatToolExecutionFailure({ tool: argv.tool, toolResult }), verbose: argv.verbose, log, logAttached: failLogAttached, failureReported });
            recordLoopToolFailure({ reason: 'tool_failure', mode: 'auto-restart-until-mergeable', message: extractToolErrorCore({ toolResult }) || formatToolExecutionFailure({ tool: argv.tool, toolResult }) });
            return { success: false, reason: 'tool_failure', latestSessionId, latestAnthropicCost };
          }
        }
        if (toolResult.success) {
          // Success - capture latest session data
          currentBackoffSeconds = watchInterval;
          if (toolResult.sessionId) {
            latestSessionId = toolResult.sessionId;
            latestAnthropicCost = toolResult.anthropicTotalCostUSD;
          }
          // Issue #1508: Compute budget stats for auto-restart-until-mergeable log comment.
          // Issue #2132: shared with the top-level run and the watch loop via
          // buildSessionBudgetStatsData, so every working session derives its own
          // stats the same way (and skips them when `--attach-logs` is disabled).
          const { buildSessionBudgetStatsData } = await import('../solve/results.mjs');
          const autoMergeBudgetStatsData = await buildSessionBudgetStatsData({
            argv,
            sessionId: latestSessionId,
            tempDir,
            resultModelUsage: toolResult.resultModelUsage,
            streamTokenUsage: toolResult.streamTokenUsage || null,
            subAgentCalls: toolResult.subAgentCalls || null,
            pricingInfo: toolResult.pricingInfo || null,
          });
          // Issue #1761: Post the working session **summary** BEFORE uploading
          // the working session **log** so the summary always appears above
          // the log in PR comment chronological order. The summary acts as a
          // human-readable header for the (potentially very long) log that
          // follows, and reordering matches the top-level flow in
          // src/cli/solve.mjs (which calls maybeAttachWorkingSessionSummary
          // before verifyResults / attachLogToGitHub).
          //
          // Issue #1728: Attach a "Working session summary" comment for this
          // iteration if the AI didn't post any comments of its own (and
          // --auto-attach-solution-summary is enabled, which it is by default).
          // Before this fix, only the top-level solve.mjs flow honoured this
          // flag, so iterations inside auto-restart-until-mergeable silently
          // dropped the AI's last message — see #1728.
          try {
            await maybeAttachWorkingSessionSummary({
              argv,
              resultSummary: toolResult.resultSummary,
              workStartTime: iterationStartTime,
              owner,
              repo,
              prNumber,
              issueNumber,
              success: true,
              pricingInfo: toolResult.pricingInfo,
              budgetStatsData: autoMergeBudgetStatsData,
            });
          } catch (summaryError) {
            reportError(summaryError, {
              context: 'attach_auto_restart_working_session_summary',
              prNumber,
              owner,
              repo,
              iteration,
              operation: 'attach_working_session_summary',
            });
            await log(formatAligned('', `⚠️  Working session summary error: ${cleanErrorMessage(summaryError)}`, '', 2));
          }

          // Attach log if enabled
          const shouldAttachLogs = argv.attachLogs || argv['attach-logs'];
          if (prNumber && shouldAttachLogs) {
            await log('');
            await log(formatAligned('📎', 'Uploading session log...', ''));
            try {
              const logFile = getLogFile();
              if (logFile) {
                // Issue #1323: Use the restart count (actual AI executions) instead of iteration (check cycles)
                // Issue #2119: `N/M` like every other auto-restart label, so the
                // limit is visible in the log title too.
                const limitContinuationLabel = maxAutoResumeIterations === 0 ? `${limitResumeCount}` : `${limitResumeCount}/${maxAutoResumeIterations}`;
                const limitMarker = limitContinuation === 'resume' ? `⏰ ${AUTO_RESUME_ON_LIMIT_RESET_MARKER}` : `🔄 ${AUTO_RESTART_ON_LIMIT_RESET_MARKER}`;
                const customTitle = limitContinuation ? `${limitMarker} ${limitContinuationLabel} Log` : `🔄 ${AUTO_RESTART_UNTIL_MERGEABLE_LOG_MARKER} ${formatAutoRestartLabel()}`;
                await attachLogToGitHub({
                  logFile,
                  targetType: 'pr',
                  targetNumber: prNumber,
                  owner,
                  repo,
                  $,
                  log,
                  sanitizeLogContent,
                  verbose: argv.verbose,
                  customTitle,
                  sessionId: latestSessionId,
                  tempDir,
                  anthropicTotalCostUSD: latestAnthropicCost,
                  publicPricingEstimate: toolResult.publicPricingEstimate,
                  pricingInfo: toolResult.pricingInfo,
                  // Issue #1225: Pass model and tool info for PR comments
                  argv,
                  requestedModel: argv.originalModel || argv.model,
                  tool: argv.tool || 'claude',
                  // Issue #1508: Include budget stats (context/token/cost) for auto-restart log
                  resultModelUsage: toolResult.resultModelUsage || null,
                  budgetStatsData: autoMergeBudgetStatsData,
                });
                await log(formatAligned('', '✅ Session log uploaded to PR', '', 2));
              }
            } catch (logUploadError) {
              reportError(logUploadError, {
                context: 'attach_auto_restart_log',
                prNumber,
                owner,
                repo,
                iteration,
                operation: 'upload_session_log',
              });
              await log(formatAligned('', `⚠️  Log upload error: ${cleanErrorMessage(logUploadError)}`, '', 2));
            }
          }
          // Issue #1763: Re-verify the PR body contains a closing keyword for
          // the issue after every auto-restart-until-mergeable iteration. The
          // AI agent can rewrite the PR description mid-session and any
          // iteration may end up being the last one (mergeable, max-iters,
          // billing limit, etc.), so this check cannot be deferred to the
          // top-level verifyResults path.
          if (prNumber && issueNumber && owner && repo) {
            try {
              await log(formatAligned('🔗', 'Verifying PR issue link after iteration...', '', 2));
              await ensurePullRequestIssueLink({
                prNumber,
                issueNumber,
                owner,
                repo,
                argv,
              });
            } catch (issueLinkError) {
              reportError(issueLinkError, {
                context: 'ensure_pr_issue_link_auto_restart_iteration',
                prNumber,
                owner,
                repo,
                iteration,
                operation: 'ensure_pr_issue_link',
              });
              await log(formatAligned('', `⚠️  PR issue link check error: ${cleanErrorMessage(issueLinkError)}`, '', 2));
            }
          }
          await log('');
          await log(formatAligned('✅', `${argv.tool.toUpperCase()} execution completed:`, 'Checking if PR is now mergeable...'));
        }
        // Issue #1827: Register every comment the authenticated account posted
        // during this AI session (free-form status comments like "✅ CI now
        // green" the agent writes itself, which bypass postTrackedComment and
        // match no tool marker). Tracking their IDs stops the next iteration's
        // checkForNonBotComments from mistaking them for fresh human feedback.
        try {
          const tracked = await trackAuthenticatedUserCommentsSince(owner, repo, prNumber, issueNumber, iterationStartTime, quietProbe($), { verbose: argv.verbose });
          if (argv.verbose && tracked.length > 0) {
            await log(formatAligned('🧷', 'Tracked own session comments:', `${tracked.length} (won't count as new feedback)`, 2));
          }
        } catch (trackError) {
          reportError(trackError, {
            context: 'track_authenticated_user_session_comments',
            prNumber,
            owner,
            repo,
            operation: 'track_session_comments',
          });
        }
        // Update last check time after restart
        lastCheckTime = new Date();
      } else if (blockers.length > 0) {
        // There are blockers but none that warrant an AI restart
        // Issue #1314: Distinguish between different waiting reasons
        const pendingBlocker = blockers.find(b => b.type === 'ci_pending');
        const cancelledOnly = blockers.every(b => b.type === 'ci_cancelled' || b.type === 'ci_pending');
        const cancelledBlocker = blockers.find(b => b.type === 'ci_cancelled');
        // Issue #1712: When `details` contain URLs (which they now always do for ci_pending /
        // ci_cancelled blockers), comma-joining them produces an unreadable single-line wall
        // of text. Render the first detail inline (with the message as the header) and any
        // additional details on their own indented lines. Each detail is already
        // self-explanatory: "<name> [<status>] — <url>".
        const renderBlocker = (icon, header, blocker) => {
          if (!blocker.details || blocker.details.length === 0) {
            return log(formatAligned(icon, header, blocker.message, 2));
          }
          if (blocker.details.length === 1) {
            return log(formatAligned(icon, header, blocker.details[0], 2));
          }
          return (async () => {
            await log(formatAligned(icon, header, blocker.message, 2));
            for (const detail of blocker.details) {
              await log(formatAligned('', '', detail, 4));
            }
          })();
        };
        if (cancelledOnly && cancelledBlocker) {
          await renderBlocker('🔄', 'Waiting for re-triggered CI:', cancelledBlocker);
        } else if (pendingBlocker) {
          await renderBlocker('⏳', 'Waiting for CI:', pendingBlocker);
          // Issue #4048/#4258: a HEAD workflow run never started, with all checks passed or none registered.
          const unstarted = ciStatus?.status === 'success' || ciStatus?.status === 'no_checks' ? await stuckCiMonitor.onPendingWorkflowRuns({ sha: currentHeadSha || ciStatus.sha }) : null;
          if (unstarted?.summary) watchProgress.report({ blockers, unstarted }); // Issue #4091: not started, approval needed
          if (unstarted?.action === 'stop') {
            await log(formatAligned('🛑', 'CI never started:', unstarted.message, 2), { level: 'warning' });
            return await stopWatch(unstarted.reason, unstarted.message, unstarted.details);
          }
        } else {
          await log(formatAligned('⏳', 'Waiting for:', blockers.map(b => b.message).join(', '), 2));
        }
      } else {
        await log(formatAligned('', 'No action needed', 'Continuing to monitor...', 2));
      }
      // Issue #1827: Advance the check window monotonically — never move it
      // backwards. In the restart branch above, lastCheckTime was already set
      // to a moment *after* the AI session (and after any comments the agent
      // posted). currentTime was captured at the *start* of this iteration,
      // before the AI ran, so assigning it unconditionally here would rewind
      // the window and re-detect the agent's own comments as new feedback
      // (the root cause of the auto-restart loop in #1827). In the non-restart
      // branches lastCheckTime is still the previous iteration's value, which
      // is < currentTime, so this correctly advances it.
      lastCheckTime = nextMonotonicCheckTime(lastCheckTime, currentTime);
    } catch (error) {
      reportError(error, {
        context: 'watch_until_mergeable',
        prNumber,
        owner,
        repo,
        operation: 'check_and_restart',
      });
      await log(formatAligned('⚠️', 'Check failed:', cleanErrorMessage(error), 2));
      await log(formatAligned('', 'Will retry in:', `${watchInterval} seconds`, 2));
    }

    // Wait for next interval
    const actualWaitSeconds = currentBackoffSeconds;
    await log(formatAligned('⏱️', 'Next check in:', `${actualWaitSeconds} seconds...`, 2));
    await log('');
    await interruptibleSleep(actualWaitSeconds * 1000);
  }
};
// Issue #2144: the one-shot `--auto-merge` attempt moved to its own module so
// both files stay under the 1500-line limit. Re-exported for API compatibility.
const autoMergeAttempt = await import('./auto-merge-attempt.mjs');
export const { attemptAutoMerge, reportAutoMergeBlockedByIssue } = autoMergeAttempt;
/**
 * Start auto-restart-until-mergeable mode.
 *
 * The pre-flight checks (mode detection, base-branch guard, fork detection,
 * merge permissions) live in lib/github/merge/auto-merge-preflight.mjs so this file
 * stays under the 1350-line advisory threshold (issue #1593).
 */
const { runAutoMergePreflight } = await import('./auto-merge-preflight.mjs');
export const startAutoRestartUntilMergeable = async params => {
  const preflight = await runAutoMergePreflight(params);
  if (preflight.stop) {
    return preflight.result ?? null;
  }
  // Start the watch loop
  return await watchUntilMergeable(params);
};
export default {
  watchUntilMergeable,
  attemptAutoMerge,
  startAutoRestartUntilMergeable,
  checkForNonBotComments,
};
