#!/usr/bin/env node
import { prerequisiteEvidence } from '../../sessions/stop-outcome.mjs';
import { pendingDelivery } from './reconcile-notice.mjs';
import { closedIssueMergePolicy } from '../solve/closed-issue.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';

/**
 * One-shot `--auto-merge` attempt after a session ends.
 *
 * Extracted from lib/github/merge/auto-merge.mjs (Issue #2144) to keep both files
 * under the 1500-line limit while the stop-reporting paths were added.
 *
 * Issue #2144 behaviour: a closed or missing linked issue is *not* a terminal
 * state here either. The merge requirements are still evaluated, and only the
 * final merge can be held back by the closure policy or a missing issue.
 * Every other stop path reports its exact reason to
 * the pull request.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2144
 */

if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const use = globalThis.use;

const { $: __rawDollar$ } = await use('command-stream');
import { wrapDollarWithGhRetry } from '../rate-limit.mjs';
const $ = wrapDollarWithGhRetry(__rawDollar$);

const lib = await import('../../../lib.mjs');
const { log, formatAligned } = lib;

import * as githubMergeLib from './merge.mjs';
const { checkPRMergeable, mergePullRequest, waitForCI } = githubMergeLib;

const terminalStateLib = await import('../terminal-state.mjs');
const { checkGitHubTerminalState } = terminalStateLib;

// Issue #2144: these probes answer with a ~33 KB pull request object and a full
// issue object on every iteration. Issue #2130 made the helper's own default
// runner quiet, but passing `$` here bypassed it and the payloads were still
// mirrored into the attached log. Bind the quiet options to the injected `$`.
const { quietProbe } = await import('../../runtime/quiet-probe.mjs');

const toolComments = await import('../comments/tool-comments.mjs');
const { AUTO_MERGED_MARKER, postTrackedComment } = toolComments;

const stopReporting = await import('../../automation/automation-stop-reporting.mjs');
const { buildAutoMergeBlockedComment, reportAutomationStop } = stopReporting;

// Issues #3354/#3355: mergePullRequest closes (or reports) the intended issues GitHub leaves open.
import { asMergeBlocker, checkMergePrerequisites, prerequisiteHold } from './merge-prerequisites.mjs';
import { reconcileNotice, refreshMergedNotice } from './reconcile-notice.mjs';
import { postMergedNotice } from './auto-merge-ready-comment.mjs';
import { appendIssueClosingSection, formatIssueClosingReport, issueClosingOptions } from '../issues/post-merge-issue-closing.mjs';
// Issue #2306: never auto-merge a pull request that leaves required issues open.
import { checkClosingReferencesBeforeMerge } from '../solve/ensure-sub-issues.mjs';
// Issue #2395: never auto-merge a pull request that is not linked to its issue.
const { ensureIssueLinkBeforeMerge } = await import('../pulls/pr-issue-link-merge-gate.mjs');

// Issue #2182: a pull request left in draft state by a restart iteration reports
// mergeable=MERGEABLE/CLEAN, but `gh pr merge` refuses it with "Pull Request is
// still a draft". Restore "ready for review" once and retry instead of failing
// (or, in the watch loop, retrying forever).
const { classifyMergeError, MERGE_ERROR_CATEGORIES } = await import('./merge-error-classification.mjs');
import { ensurePullRequestIsReady, getPullRequestLeftInDraft } from '../pulls/pr-draft-state.mjs';
const { isLatestAiWorkAttached } = await import('../../logging/attach-state.mjs'); // Issue #2563
const { reportError } = await import('../../telemetry/sentry.mjs');

/**
 * Mark the pull request ready for review because its draft state is what blocks
 * the merge. Returns true when the state was restored (or already correct).
 */
const restoreReadyForReview = async ({ owner, repo, prNumber, reason }) => {
  const result = await ensurePullRequestIsReady({ owner, repo, prNumber, $, log, formatAligned, reason, reportError });
  return result?.ok === true;
};

const shouldDeleteBranchAfterMerge = argv => argv.autoDeleteBranchOnMerge || argv.deleteBranchAfterMerge || false;

/**
 * Report the merge blockers that prevent an automatic merge of a pull request
 * which otherwise satisfies every merge requirement (Issue #2144).
 *
 * Issue #2563: when an AI session finished after the latest attached log,
 * `attachLogWithNotice(notice)` publishes that log and the notice as one
 * comment. Otherwise the log is already on the pull request and only the
 * notice is posted.
 *
 * @returns {Promise<{posted: boolean, reason: string, skipped?: string, error?: string, combinedWithLog?: boolean}>}
 */
export const reportAutoMergeBlockedByIssue = async ({ owner, repo, prNumber, issueNumber, mergeBlockers, checkedHeadSha, verbose = false, commandRunner = $, attachLogWithNotice = null, globalState = global }) => {
  const blockers = (mergeBlockers || []).filter(Boolean);
  if (blockers.length === 0) {
    return { posted: false, reason: 'no_blockers', skipped: 'no_blockers' };
  }

  await log('');
  await log(formatAligned('⚠️', 'AUTO-MERGE HELD BACK:', blockers.map(b => b.message).join('; '), 2), { level: 'warning' });
  for (const blocker of blockers) {
    if (blocker.reason === 'merge_prerequisite') {
      for (const detail of blocker.details || []) {
        for (const { source, number, state } of prerequisiteEvidence(detail)) await log('[HIVE-MIND PREREQUISITE] ' + source + ' #' + number + ' ' + state);
      }
    }
    if (blocker.resolution && !(blockers.length > 1 && blocker.reason === 'issue_closed')) {
      await log(formatAligned('', 'Action:', blocker.resolution, 4), { level: 'warning' });
    }
  }

  const body = buildAutoMergeBlockedComment({ blockers, issueNumber, prNumber, checkedHeadSha });
  const prior = await reconcileNotice(postTrackedComment, { $: commandRunner, owner, repo, targetNumber: prNumber, body });
  if (prior) {
    const reason = blockers[0].reason;
    if (!prior.ok) {
      await log('Could not verify the existing merge notice. Check the PR conversation before retrying.', { level: 'warning' });
      return { posted: false, reason, error: 'notice_unverified' };
    }
    return prior.skipped ? { posted: false, reason, skipped: prior.skipped } : { posted: true, reason };
  }
  if (attachLogWithNotice && !isLatestAiWorkAttached(globalState)) {
    await log('📎 Attaching the latest session log together with the auto-merge held-back notice...');
    const combined = await attachLogWithNotice(body).catch(async error => {
      await log(`⚠️  Could not attach the session log with the notice: ${error.message}`, { level: 'warning' });
      return false;
    });
    if (combined === true) return { posted: true, reason: blockers[0].reason, combinedWithLog: true };
  }

  return reportAutomationStop({
    $: commandRunner,
    owner,
    repo,
    targetNumber: prNumber,
    reason: blockers[0].reason,
    mode: 'auto-merge',
    verbose,
    log,
    body,
    signature: body,
    verifyReceipt: true,
  });
};

/**
 * Attempt to auto-merge a PR after the session ends.
 * Implements the one-shot `--auto-merge` path.
 */
export const attemptAutoMerge = async params => {
  const { owner, repo, prNumber, issueNumber = null, argv } = params;

  await log('');
  await log(formatAligned('🔀', 'AUTO-MERGE:', 'Checking if PR can be merged...'));

  // Issue #2263: never turn a deliberate failure draft back into a successful
  // merge. This check precedes CI/mergeability probes and the #2182 draft
  // self-healing path, so a later failure always wins over earlier readiness.
  const readinessVeto = getPullRequestLeftInDraft({ owner, repo, prNumber });
  if (readinessVeto?.kind === 'failure') {
    await log(formatAligned('❌', 'AUTO-MERGE STOPPED:', readinessVeto.reason || 'The solution session failed or verification did not succeed', 2), { level: 'error' });
    return { success: false, reason: 'solution_session_failed', error: readinessVeto.reason };
  }

  const terminalState = await checkGitHubTerminalState({
    argv,
    log,
    owner,
    repo,
    issueNumber,
    prNumber,
    commandRunner: quietProbe($),
  });
  if (terminalState.terminal) {
    if (terminalState.success) {
      await log(formatAligned('🎉', 'PR already merged:', `#${prNumber}`, 2));
      await refreshMergedNotice(postTrackedComment, { $, owner, repo, targetNumber: prNumber }, terminalState.data?.pr);
      return { success: true, reason: 'merged', checkedHeadSha: terminalState.data?.pr?.head?.sha };
    }
    await log(formatAligned('❌', 'GITHUB TARGET UNAVAILABLE:', terminalState.message, 2), { level: 'error' });
    for (const detail of terminalState.details || []) {
      await log(formatAligned('', 'Detail:', detail, 4), { level: 'error' });
    }
    // Issue #2144: never stop silently — publish the exact reason.
    await reportAutomationStop({
      $,
      owner,
      repo,
      targetNumber: prNumber,
      reason: terminalState.reason,
      mode: 'auto-merge',
      message: terminalState.message,
      details: terminalState.details,
      verbose: argv.verbose,
      log,
    });
    return { success: false, reason: terminalState.reason, error: terminalState.message };
  }

  // Issue #2144: a disallowed closure or inaccessible issue blocks only the merge step.
  // The closing-reference check below reads a fresh issue after CI.
  const issueMergeBlockers = terminalState.mergeBlockers.filter(blocker => !['issue_closed', 'issue_unavailable'].includes(blocker.reason));

  // Issue #1226: Check merge permissions before attempting
  const { checkAutoMergeAccess } = await import('./auto-merge-preflight.mjs');
  const blocked = await checkAutoMergeAccess({ owner, repo, prNumber, argv });
  if (blocked) return blocked;

  // Wait for CI to complete (with timeout)
  const ciWaitResult = await waitForCI(
    owner,
    repo,
    prNumber,
    {
      timeout: argv.autoMergeCiTimeout || 30 * 60 * 1000, // 30 minutes default
      pollInterval: argv.autoMergeCiPollInterval || 30 * 1000, // 30 seconds default
      onStatusUpdate: async status => {
        if (argv.verbose) {
          await log(`   CI status: ${status.status}`, { verbose: true });
        }
      },
    },
    argv.verbose
  );

  // Issue #4258: CI that can never report (Actions disabled, runs waiting for an approval) is a
  // stop that needs a person, reported everywhere instead of a bare "failed or timed out" line.
  const manualCiStop = { actions_disabled: 'actions_disabled', approval_required: 'ci_approval_required' }[ciWaitResult.status];
  if (manualCiStop) {
    await log(formatAligned('🛑', 'MANUAL ACTION REQUIRED:', ciWaitResult.error, 2), { level: 'warning' });
    await reportAutomationStop({ $, owner, repo, targetNumber: prNumber, reason: manualCiStop, mode: 'auto-merge', message: ciWaitResult.error, verbose: argv.verbose, log });
    return { success: false, reason: manualCiStop, error: ciWaitResult.error };
  }

  if (!ciWaitResult.success) {
    await log(formatAligned('⚠️', 'CI check failed or timed out:', ciWaitResult.error || ciWaitResult.status, 2));
    return { success: false, reason: ciWaitResult.status, error: ciWaitResult.error };
  }

  await log(formatAligned('✅', 'CI checks passed:', 'Checking mergeability...', 2));

  // Check if PR is mergeable
  let mergeStatus = await checkPRMergeable(owner, repo, prNumber, argv.verbose);
  if (mergeStatus.terminal) {
    await log(formatAligned('❌', 'GITHUB TARGET UNAVAILABLE:', mergeStatus.reason || 'GitHub repository, pull request, issue, or branch is no longer accessible', 2), { level: 'error' });
    await reportAutomationStop({
      $,
      owner,
      repo,
      targetNumber: prNumber,
      reason: 'terminal_github_entity_error',
      mode: 'auto-merge',
      message: mergeStatus.reason,
      verbose: argv.verbose,
      log,
    });
    return { success: false, reason: 'terminal_github_entity_error', error: mergeStatus.reason };
  }

  if (!mergeStatus.mergeable && mergeStatus.isDraft) {
    // Issue #2182: the only blocker is the draft state this tool set itself.
    await log(formatAligned('📝', 'PR is a draft:', 'restoring "ready for review" before merging', 2), { level: 'warning' });
    const restored = await restoreReadyForReview({ owner, repo, prNumber, reason: 'auto-merge: draft blocks the merge' });
    if (restored) {
      mergeStatus = await checkPRMergeable(owner, repo, prNumber, argv.verbose);
    }
  }

  if (!mergeStatus.mergeable) {
    await log(formatAligned('⚠️', 'PR not mergeable:', mergeStatus.reason || 'Unknown reason', 2));
    return { success: false, reason: 'not_mergeable', error: mergeStatus.reason };
  }

  // Issue #2144: only apply issue holds after checking readiness.
  // Issue #2306: and never merge while required closing references are missing.
  // Issue #2395: and never merge without the "Fixes #N" link to the issue.
  const mergeBlockers = [...issueMergeBlockers, await ensureIssueLinkBeforeMerge({ owner, repo, issueNumber, prNumber, argv, log }), await checkClosingReferencesBeforeMerge({ owner, repo, issueNumber, prNumber, argv })].filter(Boolean);
  // A closure-only hold permits manual merge. Rule out a simultaneous
  // dependency hold even though we won't reach the final merge boundary.
  if (mergeBlockers.some(b => b.reason === 'issue_closed') && (argv.checkMergePrerequisites ?? argv['check-merge-prerequisites'] ?? true)) {
    const hold = prerequisiteHold(await checkMergePrerequisites({ owner, repo, prNumber, issueNumber }));
    if (hold) mergeBlockers.push(asMergeBlocker(hold));
  }
  if (mergeBlockers.length > 0) {
    const notice = await reportAutoMergeBlockedByIssue({ owner, repo, prNumber, issueNumber, checkedHeadSha: ciWaitResult.sha, mergeBlockers, verbose: argv.verbose });
    return { success: false, notice, checkedHeadSha: ciWaitResult.sha, reason: mergeBlockers[0].reason, error: mergeBlockers[0].message, mergeBlockers };
  }

  await log(formatAligned('✅', 'Provider checks complete.', 'Checking final merge policy...', 2));

  // Attempt to merge
  const deleteAfterMerge = shouldDeleteBranchAfterMerge(argv);
  if (deleteAfterMerge) {
    await log(formatAligned('', 'Branch cleanup:', 'will delete branch after successful merge', 2));
  }
  let mergeResult = await mergePullRequest(owner, repo, prNumber, { checkedHeadSha: ciWaitResult.sha, issueNumber, squash: argv.squash || false, checkMergePrerequisites: argv.checkMergePrerequisites ?? argv['check-merge-prerequisites'], deleteAfter: deleteAfterMerge, closedIssuePolicy: closedIssueMergePolicy(argv), requirementsReport: argv.requirementsReport, ...issueClosingOptions(argv) }, argv.verbose);

  // Issue #2182: GitHub can still refuse the merge because of the draft state
  // even when `gh pr view` already answered CLEAN/MERGEABLE (stale read).
  // Restore "ready for review" once and retry the merge exactly once.
  if (mergeResult.unverified) return { success: false, reason: 'merge_unverified', error: mergeResult.error };
  if (!mergeResult.success && classifyMergeError(mergeResult.error).category === MERGE_ERROR_CATEGORIES.DRAFT) {
    await log(formatAligned('🔧', 'Self-healing:', 'GitHub refused the merge because the PR is a draft - marking it ready', 2), { level: 'warning' });
    if (await restoreReadyForReview({ owner, repo, prNumber, reason: 'auto-merge: GitHub rejected the merge because the PR is a draft' })) {
      mergeResult = await mergePullRequest(owner, repo, prNumber, { checkedHeadSha: ciWaitResult.sha, issueNumber, squash: argv.squash || false, checkMergePrerequisites: argv.checkMergePrerequisites ?? argv['check-merge-prerequisites'], deleteAfter: deleteAfterMerge, closedIssuePolicy: closedIssueMergePolicy(argv), requirementsReport: argv.requirementsReport, ...issueClosingOptions(argv) }, argv.verbose);
    }
  }

  if (mergeResult.unverified) return { success: false, reason: 'merge_unverified', error: mergeResult.error };
  if (mergeResult.success) {
    await log(formatAligned('🎉', 'PR MERGED SUCCESSFULLY!', ''));
    // Issue #3355: what the post-merge check closed, and what it could not.
    for (const line of formatIssueClosingReport(mergeResult.issueClosing)) await log(formatAligned('', 'Linked issues:', line, 2));

    const commentBody = appendIssueClosingSection(`## 🎉 ${AUTO_MERGED_MARKER}\n\nThis pull request has been automatically merged by hive-mind after the pull request checks passed and the PR became mergeable.`, mergeResult.issueClosing);
    await postMergedNotice(postTrackedComment, { $, owner, repo, targetNumber: prNumber, body: commentBody + pendingDelivery });
    return { success: true, reason: 'merged' };
  } else {
    if (mergeResult.blocker) {
      const notice = await reportAutoMergeBlockedByIssue({ owner, repo, prNumber, issueNumber, checkedHeadSha: ciWaitResult.sha, mergeBlockers: [mergeResult.blocker], verbose: argv.verbose });
      return { success: false, notice, checkedHeadSha: ciWaitResult.sha, reason: mergeResult.category, mergeBlockers: [mergeResult.blocker] };
    }
    const classification = classifyMergeError(mergeResult.error);
    await log(formatAligned('⚠️', 'Merge failed:', mergeResult.error || 'Unknown error', 2), { level: 'warning' });
    await log(formatAligned('', 'Failure category:', classification.category, 2), { level: 'warning' });
    await reportAutomationStop({
      $,
      owner,
      repo,
      targetNumber: prNumber,
      reason: 'merge_failed',
      mode: 'auto-merge',
      message: mergeResult.error || 'GitHub rejected the merge request.',
      details: [classification.resolution, `Failure category: ${classification.category}`].filter(Boolean),
      verbose: argv.verbose,
      log,
    });
    return { success: false, reason: 'merge_failed', error: mergeResult.error };
  }
};

export default {
  attemptAutoMerge,
  reportAutoMergeBlockedByIssue,
};
