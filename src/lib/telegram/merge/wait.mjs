#!/usr/bin/env node
/* eslint-disable no-await-in-loop -- a poll loop: wait, then check again */
/**
 * Wait helpers for Telegram merge queue.
 *
 * Split from lib/telegram/merge/queue.mjs to keep that file under the
 * repository line limit.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2013
 */

/**
 * Wait for an unfinished PR to become mergeable before CI/merge processing.
 *
 * @param {Object} processor - MergeQueueProcessor-like object
 * @param {Object} item - Merge queue item
 * @param {{mergeable: boolean, terminal?: boolean, reason?: string}} initialCheck
 * @param {Object} options
 * @param {Object} options.MergeItemStatus
 * @param {string} options.conflictSkipReason
 * @param {number} options.timeoutMs
 * @param {number} options.pollIntervalMs
 * @returns {Promise<{success: boolean, status: string, error: string|null}>}
 */
export async function waitForPRReady(processor, item, initialCheck, options) {
  const { MergeItemStatus, conflictSkipReason, timeoutMs, pollIntervalMs, now = Date.now } = options;
  const deadline = now() + timeoutMs;
  let latestCheck = initialCheck;

  while (true) {
    if (processor.isCancelled || latestCheck?.cancelled) {
      return { success: false, status: 'cancelled', error: 'Cancelled' };
    }

    if (latestCheck?.terminal) {
      return {
        success: false,
        status: 'terminal',
        error: latestCheck.reason || 'GitHub repository, pull request, issue, or branch is no longer accessible',
      };
    }

    // Issue #2182: a draft pull request never becomes mergeable on its own —
    // waiting for the full CI timeout only delays the queue. Skip it right away
    // with the real reason instead of a generic "did not become mergeable".
    if (latestCheck?.isDraft) {
      return { success: false, status: 'draft', error: `PR #${item.pr.number} is a draft — mark it ready for review before merging` };
    }

    if (conflictSkipReason && latestCheck?.reason === conflictSkipReason) {
      return { success: false, status: 'conflict', error: conflictSkipReason };
    }

    if (now() >= deadline) {
      const reason = latestCheck?.reason || 'PR did not become mergeable';
      return {
        success: false,
        status: 'timeout',
        error: `Timed out waiting for PR #${item.pr.number} to become mergeable: ${reason}`,
      };
    }

    if (latestCheck?.mergeable === true) {
      item.status = MergeItemStatus.CHECKING_CI;
      item.error = null;
      return { success: true, status: 'ready', error: null };
    }

    item.status = MergeItemStatus.WAITING_READY;
    item.error = latestCheck?.reason || 'Waiting for PR to become mergeable';
    processor.log(`Waiting for PR #${item.pr.number} to become mergeable: ${item.error}`);
    if (processor.onProgress) {
      await processor.onProgress(processor.getProgressUpdate());
    }

    // Issue #2072: `processor.sleep` returns early on cancel. The poll interval defaults
    // to 5 minutes, which previously kept `/merge` running long after Cancel was pressed.
    const remaining = deadline - now();
    if (processor.isCancelled || remaining <= 0) continue;
    await processor.sleep(Math.min(pollIntervalMs, remaining));
    if (processor.isCancelled || now() >= deadline) continue;

    latestCheck = await processor.checkPRMergeable(processor.owner, processor.repo, item.pr.number, processor.verbose, { isCancelled: () => processor.isCancelled });
  }
}

export default {
  waitForPRReady,
};
