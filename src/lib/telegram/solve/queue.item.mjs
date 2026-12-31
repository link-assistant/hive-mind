import { restoredRetryReason } from '../../queue/launch-retry.mjs';
import { taskOperation } from '../../sessions/task-operation.mjs';
import { escapeMarkdown } from '../messages/telegram-markdown.mjs';

export const QueueItemStatus = {
  QUEUED: 'queued',
  WAITING: 'waiting',
  STARTING: 'starting',
  STARTED: 'started',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
};
/**
 * Queue item representing a /solve command request
 */
export class SolveQueueItem {
  constructor(options) {
    this.id = options.id || options.ctx?.intake?.queueId || `solve-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`; // #4143: restored items keep their id
    this.url = options.url;
    this.operation = taskOperation(options);
    this.args = options.args;
    this.ctx = options.ctx;
    this.requester = options.requester;
    this.infoBlock = options.infoBlock || escapeMarkdown(options.url) || '';
    this.command = ['task', 'fix'].includes(options.command) ? options.command : 'solve';
    this.commandAlias = options.commandAlias || null; // #2109: retain Telegram spelling for resume guidance
    this.tool = options.tool || 'claude';
    // Issue #1983: preserve per-command isolation through queued execution.
    this.perCommandIsolation = options.perCommandIsolation || null;
    // Issue #1688: keep parsed URL context (owner/repo/number/type) so completion   notifications can look up linked PRs for issue URLs.
    this.urlContext = options.urlContext || null;
    // Issue #1688: requester user ID for /subscribe duplicate-suppression.
    this.requesterUserId = options.ctx?.from?.id ?? null;
    // Issue #594: --show-limits virtual option (hive-telegram-bot only).
    this.showLimits = options.showLimits === true;
    this.limitsAtStart = options.limitsAtStart || null;
    this.locale = options.locale || null;
    this.createdAt = options.createdAt ? new Date(options.createdAt) : new Date();
    this.startedAt = null;
    this.status = QueueItemStatus.QUEUED;
    this.waitingReason = null;
    const retry = options.ctx?.intake?.retry;
    if (retry) {
      this.launchHistory = retry.launchHistory;
      this.nextAttemptAt = retry.nextAttemptAt;
      this.setWaiting(escapeMarkdown(restoredRetryReason(retry)));
    }
    this.error = null;
    this.result = null;
    this.sessionName = null;
    // Issue #2823: how the detached session ended (set by recordSessionCompletion). STARTED only means the launch succeeded.
    this.sessionOutcome = null;
    // Message tracking - forget after STARTED
    this.messageInfo = null; // { chatId, messageId, messageThreadId }
    // Track when we last updated the Telegram message See: https://github.com/link-assistant/hive-mind/issues/1078
    this.lastMessageUpdateTime = null;
    // Issue #2571: what the Telegram message shows now, to skip edits that would not change it.
    this.lastRenderedText = null;
    this.lastRenderedPosition = null;
    this.lastRenderedReason = null;
  }
  setWaiting(reason) {
    this.status = QueueItemStatus.WAITING;
    this.waitingReason = reason;
  }
  /**
   * Update status to starting
   */
  setStarting() {
    this.status = QueueItemStatus.STARTING;
    this.startedAt = new Date();
    this.waitingReason = null;
  }
  /**
   * Update status to started and clear message tracking
   * @param {string} sessionName - Session name for debugging
   */
  setStarted(sessionName) {
    this.status = QueueItemStatus.STARTED;
    this.sessionName = sessionName;
    // Terminal status - forget message tracking
    this.messageInfo = null;
  }
  /**
   * Mark item as failed
   * @param {Error|string} error - Error that occurred
   */
  setFailed(error, result, { unconfirmed = false } = {}) {
    // Leave the intake reservation for reconciliation when dispatch may have succeeded.
    if (unconfirmed) this.launchUnconfirmed = true;
    else this.ctx?.intake?.finish?.('failed', result);
    this.status = QueueItemStatus.FAILED;
    const message = error instanceof Error ? error.message : error;
    this.error = typeof message === 'string' && message.includes('LAUNCH_PERSISTENCE_FAILED') ? 'Launch record write failed after container start' : message;
  }
  /**
   * Mark item as cancelled
   */
  setCancelled() {
    this.status = QueueItemStatus.CANCELLED;
    const receipt = this.ctx?.intake;
    // Start the transaction before cancel() returns. A synchronous store
    // can close on the same turn, while a remote writer still needs an ack.
    if (receipt?.finish) this.cancellationSaved = saveCancellation(receipt);
  }
  /**
   * Get wait time in queue (ms)
   */
  getWaitTime() {
    const endTime = this.startedAt || new Date();
    return endTime - this.createdAt;
  }
  /**
   * Format for display
   * @returns {string}
   */
  toString() {
    return `[${this.id}] ${this.url} (${this.status})`;
  }
}

async function saveCancellation(receipt) {
  try {
    return await receipt.finish('cancelled');
  } catch (error) {
    console.error('[solve_queue] Cancellation receipt failed', error?.code || error?.name);
    return false;
  }
}

// Only a completion from the reserved session can settle an ambiguous
// dispatch. A URL may belong to several attempts, including direct starts.
export function reconcileUnconfirmedLaunch(queue, names, exitCode) {
  if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) return null;
  const index = queue.failed.findLastIndex(item => item.launchUnconfirmed && item.sessionName && names.has(item.sessionName));
  if (index === -1) return null;
  const [item] = queue.failed.splice(index, 1);
  delete item.launchUnconfirmed;
  item.error = null;
  item.setStarted(item.sessionName);
  queue.completed.push(item);
  if (queue.completed.length > 100) queue.completed.shift();
  queue.stats.totalFailed--;
  queue.stats.totalCompleted++;
  // The listener is synchronous. Preserve the reservation if the journal
  // cannot be updated, as in the normal launch path.
  Promise.resolve()
    .then(() => item.ctx?.intake?.launch?.(item.sessionName, item.executionUuid))
    .catch(error => console.error('[intake] Launch reconciliation failed', error?.name));
  return item;
}
