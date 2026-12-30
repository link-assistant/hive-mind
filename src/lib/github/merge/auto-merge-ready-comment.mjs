#!/usr/bin/env node
/**
 * The status comment `watchUntilMergeable` posts once the pull request is
 * ready (without `--auto-merge`): "✅ Ready to merge", or, when the review gate
 * holds it back, "🟡 Ready for review — blocked by …" (issue #4082, case 6).
 *
 * Two layers of deduplication:
 *   1. `state` (in memory, per watch loop): issue #1371. The loop resets it when
 *      the head SHA changes, so a new commit gets a fresh comment.
 *   2. `checkForExistingComment` on the PR history: issue #1567. It catches a
 *      second, concurrent watch loop that found the PR ready at the same time.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/4082
 */

import { reconcileNotice } from './reconcile-notice.mjs';
import { READY_TO_MERGE_MARKER } from '../comments/tool-comments.mjs';
import { READY_FOR_REVIEW_BLOCKED_SIGNATURE, buildReadyForReviewBlockedComment } from './auto-merge-review-gate.mjs';

/** Issue #1345: the CI line differs when no CI is configured or none ran. */
export const buildReadyCiLine = ({ noCiConfigured, noCiTriggered, workflowRunConclusions }) => (noCiConfigured ? '- No CI/CD checks are configured for this repository' : noCiTriggered ? (workflowRunConclusions ? `- CI workflows completed without executing (${workflowRunConclusions})` : '- CI workflows exist but were not triggered for this commit') : '- All CI checks have passed');

/** A fresh dedup state; the watch loop resets it in place when the head SHA changes. */
export const createReadyCommentState = () => ({ readyToMergeCommentPosted: false, blockedCommentKey: null });
export const resetReadyCommentState = state => Object.assign(state, createReadyCommentState());

/**
 * Posts the final ready status comment once per state and returns the outcome.
 *
 * @returns {Promise<'blocked'|'ready'|'skipped'|'failed'>}
 */
export const postReadyStatusComment = async ({ $, owner, repo, prNumber, holds = [], ciLine, issueMergeBlockers = [], state, verbose = false, log, formatAligned, checkForExistingComment, postTrackedComment }) => {
  try {
    const holdsKey = holds.length > 0 ? JSON.stringify([holds, ciLine]) : null;
    if (holdsKey) {
      // Issue #4082 (case 6): "Ready for review — blocked by …" instead of "Ready to merge",
      // posted again only when the holds change.
      if (holdsKey === state.blockedCommentKey) return 'skipped';
      const body = buildReadyForReviewBlockedComment({ holds, ciLine });
      const prior = await reconcileNotice(postTrackedComment, { $, owner, repo, targetNumber: prNumber, body });
      if (prior) {
        if (!prior.ok) return 'failed';
        state.blockedCommentKey = holdsKey;
        state.readyToMergeCommentPosted = false;
        return prior.skipped ? 'skipped' : 'blocked';
      }
      const alreadyPosted = !$ && state.blockedCommentKey === null && (await checkForExistingComment(owner, repo, prNumber, READY_FOR_REVIEW_BLOCKED_SIGNATURE, verbose));
      if (!alreadyPosted) {
        const result = await postTrackedComment({ $, owner, repo, verifyReceipt: true, targetNumber: prNumber, body });
        if (result?.ok !== true) return 'failed';
      }
      state.blockedCommentKey = holdsKey;
      state.readyToMergeCommentPosted = false;
      return alreadyPosted ? 'skipped' : 'blocked';
    }
    if (state.readyToMergeCommentPosted) {
      await log(formatAligned('', `Skipping duplicate "${READY_TO_MERGE_MARKER}" comment (already posted this session)`, '', 2));
      return 'skipped';
    }
    if (!$ && (await checkForExistingComment(owner, repo, prNumber, `## ✅ ${READY_TO_MERGE_MARKER}`, verbose))) {
      await log(formatAligned('', `Skipping duplicate "${READY_TO_MERGE_MARKER}" comment (already posted by another process)`, '', 2));
      state.readyToMergeCommentPosted = true;
      return 'skipped';
    }
    // Issue #2144: a closed/unavailable linked issue does not stop this mode, but the
    // comment states it so the reader knows why no automatic merge will follow.
    const issueLine =
      issueMergeBlockers.length > 0
        ? `\n\nNote: ${issueMergeBlockers.map(b => b.message).join(' ')} ${issueMergeBlockers
            .map(b => b.resolution)
            .filter(Boolean)
            .join(' ')}`
        : '';
    // Issue #2492: "uncommitted" is what was checked, and the comment states checked facts only.
    const body = `## ✅ ${READY_TO_MERGE_MARKER}\n\nThis pull request is now ready to be merged:\n${ciLine}\n- No merge conflicts\n- No uncommitted changes${issueLine}`;
    // Issue #1625: a tracked comment cannot count as an AI-authored comment.
    const result = (await reconcileNotice(postTrackedComment, { $, owner, repo, targetNumber: prNumber, body })) ?? (await postTrackedComment({ $, owner, repo, verifyReceipt: true, targetNumber: prNumber, body }));
    if (result?.ok !== true) return 'failed';
    state.readyToMergeCommentPosted = true;
    state.blockedCommentKey = null;
    return result.skipped ? 'skipped' : 'ready';
  } catch {
    return 'failed';
  }
};

export default { buildReadyCiLine, createReadyCommentState, resetReadyCommentState, postReadyStatusComment };

/** A lost notification must never trigger a second merge. */
export async function postMergedNotice(postTrackedComment, options, warn = console.warn) {
  try {
    const result = (await reconcileNotice(postTrackedComment, options)) ?? (await postTrackedComment({ ...options, verifyReceipt: true }));
    if (result?.ok === true) return true;
  } catch {
    // The diagnostic below excludes the command and private comment text.
  }
  warn(`PR #${options.targetNumber} merged. Check for its success comment before posting again.`);
  return false;
}

// A CI wait can outlive a close, reopen or push. Never recommend manual
// action from the issue snapshot taken before that wait.
export function readinessAfterChecks(fresh, { checkedHeadSha, prNumber, issueNumber, holds }) {
  if (fresh.terminal) return { action: 'refresh' };
  const { pr, issue } = fresh.data || {};
  if (!checkedHeadSha || pr?.state !== 'open' || pr.number !== Number(prNumber) || !pr.head?.sha || pr.errors || pr.error || pr.merged || pr.draft) return { action: 'stop' };
  if (pr.head.sha !== checkedHeadSha) return { action: 'refresh' };
  if (issueNumber && String(issueNumber) !== String(prNumber) && (issue?.number !== Number(issueNumber) || issue.error || issue.errors || !['open', 'closed'].includes(issue.state))) {
    holds.push({ reason: 'issue_unverified', title: 'Linked issue', message: 'Issue state could not be verified.', resolution: 'Check issue access and retry.', items: [] });
    return { action: 'report', issueMergeBlockers: [] };
  }
  return { action: 'report', issueMergeBlockers: fresh.mergeBlockers };
}
