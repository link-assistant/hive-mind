import { randomInt } from 'node:crypto';
import { promptText } from '../../prompts/prompt-text.mjs';
/**
 * Guard rails for the --auto-merge / --auto-restart-until-mergeable watch loop.
 *
 * Issue #2182: a single task stayed in the "Processing" state for 4d 12h 13m 35s
 * because the watch loop had no answer for a pull request it could never merge:
 * no wall-clock ceiling, no classification of the merge failure and no reaction to
 * a pull request left in draft. Those three decisions live here so that
 * `watchUntilMergeable()` only keeps the control flow (`continue` / `return`) and
 * the loop state.
 *
 * These are *defense in depth*. The root cause of #2182 is that hive-mind did not
 * put the pull request back to "ready for review" when the working session ended;
 * that is fixed in lib/github/pulls/pr-draft-state.mjs and its callers. The guards below make
 * sure that a pull request which is a draft anyway - for instance because a human
 * drafted it, or because the process was SIGKILLed before the safety nets ran -
 * costs a few seconds instead of several days.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2182
 */

// Static imports on purpose (issue #3469): on Node 26 (V8 14.6) a top-level
// `await import()` of a module that is still evaluating-async in the same graph
// - here when a caller statically imports this file and lib/github/pulls/pr-draft-state.mjs,
// which waits on lib/config/config.mjs's top-level await - resolves to its namespace
// before it ran, so destructuring it threw "Cannot access
// 'ensurePullRequestIsReady' before initialization".
// See experiments/node26-tla-tdz/README.md.
import { classifyMergeError, MAX_CONSECUTIVE_MERGE_FAILURES } from './merge-error-classification.mjs';
import { ensurePullRequestIsReady, getPullRequestLeftInDraft } from '../pulls/pr-draft-state.mjs';

export { MAX_CONSECUTIVE_MERGE_FAILURES };

/**
 * How long to wait after restoring "ready for review" before the next
 * mergeability check. Short on purpose: nothing is running, we only need GitHub
 * to reflect the new state.
 */
export const DRAFT_RECHECK_DELAY_MS = 5000;

/** Default wall-clock ceiling for the auto-restart-until-mergeable loop. */
export const DEFAULT_WATCH_TIMEOUT_HOURS = 24;

/** How many times the loop may restore "ready for review" before giving up. */
export const MAX_DRAFT_SELF_HEALS = 3;

/**
 * Normalize the `--auto-restart-until-mergeable-timeout-hours` value. `0` (and
 * any negative input) means "no wall-clock limit"; when the flag is absent the
 * default keeps a run from silently occupying a queue slot for days, as happened
 * in the reported 4d 12h run.
 *
 * @param {number|string|null|undefined} raw
 * @returns {number} hours, 0 = unlimited
 */
export const normalizeWatchTimeoutHours = raw => {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_WATCH_TIMEOUT_HOURS;
  const parsed = Number(raw);
  // A non-numeric value is a typo, not a request for an unlimited run: fall back
  // to the default instead of silently disabling the timeout again (issue #2182).
  if (!Number.isFinite(parsed)) return DEFAULT_WATCH_TIMEOUT_HOURS;
  if (parsed <= 0) return 0;
  return parsed;
};

/**
 * Decide whether the watch loop has exceeded its monitoring time budget.
 *
 * @returns {{message: string, details: string[]}|null} null while within budget
 */
export const evaluateWatchTimeout = ({ watchTimeoutHours, watchStartedAt, now, pausedMs = 0, checksCompleted }) => {
  if (!(watchTimeoutHours > 0)) return null;
  const elapsedHours = (now - watchStartedAt - pausedMs) / 3600000;
  if (elapsedHours < watchTimeoutHours) return null;
  return {
    message: `Auto-restart-until-mergeable stopped after ${elapsedHours.toFixed(1)}h (limit: ${watchTimeoutHours}h, ${checksCompleted} checks). The pull request never became mergeable.`,
    details: ['Raise or disable the limit with --auto-restart-until-mergeable-timeout-hours (0 = unlimited).'],
  };
};

export async function announceUsageLimitWait({ resetTime, baseWaitMs, bufferMs, maxJitterMs, limitResumeCount, maxAutoResumeIterations, resumeSessionId, log, formatAligned, now = Date.now() }) {
  const jitterMs = maxJitterMs > 0 ? randomInt(Math.min(maxJitterMs, 2 ** 48 - 1)) : 0;
  const waitMs = baseWaitMs + bufferMs + jitterMs;
  const resumeAt = now + waitMs;
  const resumeTimeUTC = new Date(resumeAt)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d+Z$/, ' UTC');
  await log('');
  await log(formatAligned('⏳', 'USAGE LIMIT REACHED', ''));
  await log(formatAligned('', 'Reset time:', resetTime || 'Unknown', 2));
  await log(formatAligned('', 'Waiting:', `${Math.round(waitMs / 60000)} min (reset + ${Math.round(bufferMs / 60000)} min buffer + ${Math.round(jitterMs / 1000)}s jitter)`, 2));
  await log(formatAligned('', 'Resume at:', resumeTimeUTC, 2));
  await log(formatAligned('', 'Auto-resume iteration:', maxAutoResumeIterations === 0 ? `${limitResumeCount}` : `${limitResumeCount}/${maxAutoResumeIterations}`, 2));
  await log(formatAligned('', 'Action:', 'Posting GitHub comment and waiting for limit reset', 2));
  if (resumeSessionId) await log(formatAligned('', 'Session ID:', resumeSessionId, 2));
  await log('');
  return resumeAt;
}

/**
 * Issue #2312: the feedback a deliberate draft hands to the next AI session.
 *
 * A deliberate draft is the verdict of the previous working session ("no changes",
 * "the session failed"), so the next session must hear that verdict, not the
 * generic "the PR is a draft".
 *
 * @param {{kind: string, reason: (string|null)}} deliberate
 * @returns {{restartReason: string, feedbackLines: string[]}}
 */
export const buildDeliberateDraftFeedback = deliberate => {
  if (deliberate?.kind === 'no_changes') {
    return {
      restartReason: promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text1'),
      feedbackLines: [promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text2'), '', promptText('prompt.templates.solve-auto-merge.watchUntilMergeable_text4')],
    };
  }
  // Issue #3211: the run finished but changed nothing; that is not a failed session.
  if (deliberate?.kind === 'no_session_changes') {
    return {
      restartReason: promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text3'),
      feedbackLines: [promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text4'), `  ${deliberate.reason || promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text6')}`, '', promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text7')],
    };
  }
  // Issue #3330: the session's effect could not be measured; that is not a failed session either.
  if (deliberate?.kind === 'session_effect_unverified') {
    return {
      restartReason: promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text8'),
      feedbackLines: [promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text9'), `  ${deliberate.reason || promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text11')}`, '', promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text12')],
    };
  }
  const reason = deliberate?.reason || promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text13');
  return {
    restartReason: promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text14', { reason: String(reason) }),
    feedbackLines: [promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text15'), `  ${reason}`, '', promptText('prompt.templates.solve-auto-merge-guards.buildDeliberateDraftFeedback.text16')],
  };
};

/**
 * React to a pull request that is still a draft while no AI session is running.
 *
 * GitHub answers mergeable=MERGEABLE / mergeStateStatus=CLEAN for such a pull
 * request, so nothing else in the loop notices - the merge then fails with
 * "Pull Request is still a draft" on every single check, which is exactly the
 * 2692-iteration loop reported in #2182.
 *
 * Issue #2312: a draft this process left on purpose (empty diff, failed session)
 * is not a leftover to heal. `ensurePullRequestIsReady` answers it with
 * `left_in_draft_on_purpose`, which the guard used to count as "Draft restored";
 * three such fake restores stopped the run with `draft_pull_request` and no AI
 * session was ever restarted. Such a draft now asks the loop to `restart` the AI
 * with the verdict as feedback, and only a real conversion counts as a restore.
 *
 * @param {Object} options
 * @param {{draftSelfHealCount: number}} options.state - mutable loop state
 * @returns {Promise<{action: 'stop'|'retry'|'continue'|'restart', reason?: string, deliberate?: Object}>}
 */
export const resolveDraftBlocker = async ({ owner, repo, prNumber, $, log, formatAligned, reportError, reportAutomationStop, verbose, state, ensureReady = ensurePullRequestIsReady }) => {
  const deliberate = getPullRequestLeftInDraft({ owner, repo, prNumber });
  if (deliberate) {
    await log(formatAligned('📝', 'PR is a draft:', `left in draft by the last working session (${deliberate.reason || deliberate.kind}) - restarting the AI session`, 2), { level: 'warning' });
    return { action: 'restart', reason: deliberate.kind, deliberate };
  }

  await log(formatAligned('📝', 'PR is a draft:', 'no AI session is running - restoring "ready for review"', 2), { level: 'warning' });

  const attempts = state.draftSelfHealCount + (state.failedDraftAttempts ?? 0);
  if (attempts >= MAX_DRAFT_SELF_HEALS) {
    const message = `Pull request #${prNumber} keeps returning to draft state (${attempts} restore attempts). A draft pull request cannot be merged.`;
    await log(formatAligned('❌', 'DRAFT STATE UNRECOVERABLE:', message, 2), { level: 'error' });
    await reportAutomationStop({ $, owner, repo, targetNumber: prNumber, reason: 'draft_pull_request', mode: 'auto-restart-until-mergeable', message, details: ['Mark the pull request as ready for review manually (gh pr ready), then rerun.'], verbose, log });
    return { action: 'stop', reason: 'draft_pull_request' };
  }

  const readyResult = await ensureReady({ owner, repo, prNumber, $, log, formatAligned, reason: 'auto-restart-until-mergeable: draft blocks the merge', reportError });
  // Only a real conversion (or GitHub already reporting "ready") is a restore.
  if (readyResult?.ok && (readyResult.changed || readyResult.reason === 'already_in_target_state')) {
    state.draftSelfHealCount++;
    await log(formatAligned('✅', 'Draft restored:', `PR #${prNumber} is ready for review again (attempt ${state.draftSelfHealCount}/${MAX_DRAFT_SELF_HEALS})`, 2));
    return { action: 'retry' };
  }
  const leftOnPurpose = getPullRequestLeftInDraft({ owner, repo, prNumber });
  if (leftOnPurpose) {
    return { action: 'restart', reason: leftOnPurpose.kind, deliberate: leftOnPurpose };
  }

  state.failedDraftAttempts = (state.failedDraftAttempts ?? 0) + 1;
  await log(formatAligned('⚠️', 'Draft restore failed:', readyResult?.error || readyResult?.reason || 'unknown error', 2), { level: 'warning' });
  return { action: 'continue' };
};

/**
 * Classify a failed `gh pr merge` and decide what the watch loop should do next.
 *
 * Before #2182 every failure - terminal or not - printed "Will continue
 * monitoring..." and was retried every 120 seconds forever (5384 identical
 * failures in the reported run).
 *
 * @param {Object} options
 * @param {{draftSelfHealCount: number, consecutiveMergeFailures: number}} options.state - mutable loop state
 * @returns {Promise<{action: 'stop'|'retry'|'continue', reason?: string}>}
 */
export const resolveMergeFailure = async ({ error, owner, repo, prNumber, $, log, formatAligned, reportError, reportAutomationStop, verbose, state }) => {
  state.consecutiveMergeFailures++;
  const classification = classifyMergeError(error);
  await log(formatAligned('⚠️', 'Auto-merge failed:', error || 'Unknown error', 2), { level: 'warning' });
  await log(formatAligned('', 'Failure category:', `${classification.category} (attempt ${state.consecutiveMergeFailures}/${MAX_CONSECUTIVE_MERGE_FAILURES})`, 2), { level: 'warning' });
  if (classification.resolution) {
    await log(formatAligned('', 'Resolution:', classification.resolution, 2), { level: 'warning' });
  }

  if (classification.recoverable && classification.category === 'draft' && state.draftSelfHealCount + (state.failedDraftAttempts ?? 0) < MAX_DRAFT_SELF_HEALS) {
    state.draftSelfHealCount++;
    await log(formatAligned('🔧', 'Self-healing:', `marking PR #${prNumber} as ready for review (attempt ${state.draftSelfHealCount}/${MAX_DRAFT_SELF_HEALS})`, 2));
    const readyResult = await ensurePullRequestIsReady({ owner, repo, prNumber, $, log, formatAligned, reason: 'auto-merge: GitHub rejected the merge because the PR is a draft', reportError });
    if (readyResult?.ok && (readyResult.changed || readyResult.reason === 'already_in_target_state')) return { action: 'retry' };
  }

  if (classification.terminal || state.consecutiveMergeFailures >= MAX_CONSECUTIVE_MERGE_FAILURES) {
    const message = `GitHub refused to merge pull request #${prNumber}: ${error || 'Unknown error'}`;
    await log(formatAligned('❌', 'AUTO-MERGE STOPPED:', classification.terminal ? 'the failure is terminal - retrying cannot succeed' : `${state.consecutiveMergeFailures} consecutive merge failures`, 2), { level: 'error' });
    await reportAutomationStop({ $, owner, repo, targetNumber: prNumber, reason: 'merge_failed', mode: 'auto-merge', message, details: [classification.resolution || 'Merge the pull request manually after resolving the cause.', `Failure category: ${classification.category}`], verbose, log });
    return { action: 'stop', reason: 'merge_failed' };
  }

  return { action: 'continue' };
};

export default {
  DRAFT_RECHECK_DELAY_MS,
  DEFAULT_WATCH_TIMEOUT_HOURS,
  MAX_DRAFT_SELF_HEALS,
  MAX_CONSECUTIVE_MERGE_FAILURES,
  normalizeWatchTimeoutHours,
  evaluateWatchTimeout,
  resolveDraftBlocker,
  resolveMergeFailure,
};

/**
 * Issue #2211: revert a solver placeholder that survived into the pull request diff.
 *
 * `src/cli/solve.mjs` reverts the placeholder before this loop starts, so reaching
 * here means the session that created it crashed, was resumed from a different
 * working directory, or was restarted inside the loop. Merging anyway publishes
 * hive-mind's own scaffolding to the default branch, which is what happened to
 * https://github.com/konard/audio-decomposer/pull/3 - and, eight times over, to
 * the `.gitkeep` on the default branch of the template repository it was
 * generated from. See docs/case-studies/issue-2211.
 *
 * Failure is not fatal: the caller re-measures the diff, and a placeholder that
 * could not be reverted still keeps the pull request from looking mergeable.
 *
 * @returns {Promise<boolean>} whether a cleanup was attempted
 */
export const revertPlaceholderBeforeMerge = async ({ changeStats, tempDir, branchName, argv, log, formatAligned, cleanErrorMessage }) => {
  if (!tempDir || !(changeStats?.placeholderSections > 0)) return false;
  await log(formatAligned('🧹', 'Placeholder in diff:', 'reverting the solver placeholder file before it can be merged', 2), { level: 'warning' });
  try {
    const { cleanupClaudeFile } = await import('../solve/results.mjs');
    await cleanupClaudeFile(tempDir, branchName, null, argv);
  } catch (error) {
    await log(formatAligned('⚠️', 'Placeholder cleanup failed:', cleanErrorMessage(error), 2), { level: 'warning' });
  }
  return true;
};
