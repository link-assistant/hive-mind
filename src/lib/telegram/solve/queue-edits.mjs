import { deliveryContext, deliveryOutcome } from '../delivery.mjs';
import { editTaskStatus } from '../messages/task-status.mjs';
import { isTelegramMessageNotModifiedError } from '../messages/telegram-safe-reply.mjs';

// Serialize by task, including edits already in HTTP when /stop arrived.
// A queued obsolete update consumes no Telegram quota.
const cards = new WeakMap();
export async function queueEdit(item, operation, terminal = false) {
  const prior = cards.get(item);
  if (prior?.terminal || (!terminal && item.status === 'cancelled')) return 'skipped';
  const card = { terminal };
  cards.set(item, card);
  card.done = (async () => {
    await prior?.done;
    if (cards.get(item) !== card || (!terminal && item.status === 'cancelled')) return 'skipped';
    return deliveryContext.run({ ...deliveryContext.getStore(), terminal }, operation);
  })();
  return card.done;
}

// Repeating the same edit is idempotent. An unchanged response verifies
// an edit whose original receipt was lost. Never retry a send this way.
export async function terminalEdit(telegram, route, text, verbose) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // eslint-disable-next-line no-await-in-loop -- only repeat an edit after losing its receipt
      await deliveryContext.run({ ...deliveryContext.getStore(), stage: 'result', terminal: true }, () => editTaskStatus(telegram, route.chatId, route.messageId, undefined, text, { verbose, business_connection_id: route.businessConnectionId, message_thread_id: route.messageThreadId }));
      return true;
    } catch (error) {
      if (isTelegramMessageNotModifiedError(error)) return true;
      const outcome = deliveryOutcome(error);
      if (!attempt && ['uncertain', 'cancelled', 'unsent'].includes(outcome)) continue;
      console.warn('[telegram-bot] Stop edit unconfirmed', outcome);
      return false;
    }
  }
  return false;
}

import { matchesMessage } from '../state/receipt-proof.mjs';
import { isTelegramLocalThrottleError, isTelegramRateLimitError } from '../rate-limit.mjs';

export async function renderItemMessage(queue, item, text, trackUpdateTime, options) {
  if (!item.messageInfo || !item.ctx) return 'skipped';
  // Issue #2571: 38% of production edits re-sent the text the message already showed. Telegram
  // answers those with "message is not modified" but still counts them against the group limit.
  if (item.lastRenderedText === text) {
    if (trackUpdateTime) item.lastMessageUpdateTime = Date.now();
    return 'unchanged';
  }
  try {
    const { chatId, messageId } = item.messageInfo;
    if (!messageId) return 'failed';

    const result = await editTaskStatus(item.ctx.telegram, chatId, messageId, undefined, text, options);
    if (!matchesMessage(result, { chat_id: chatId, message_id: messageId, message_thread_id: options.message_thread_id ?? 0, business_connection_id: options.business_connection_id }, true, 'editMessageText', item.ctx.botInfo?.id)) return 'failed';
    item.lastRenderedText = text;
    if (trackUpdateTime) {
      item.lastMessageUpdateTime = Date.now();
    }
    return 'updated';
  } catch (error) {
    if (isTelegramMessageNotModifiedError(error)) {
      // The message already shows this text (issue #2301), so it is up to date.
      item.lastRenderedText = text;
      if (trackUpdateTime) item.lastMessageUpdateTime = Date.now();
      return 'unchanged';
    }
    if (isTelegramRateLimitError(error)) {
      // Issue #2571: the governor already logged it; the next cycle retries this card.
      if (queue.verbose) queue.log(isTelegramLocalThrottleError(error) ? 'Message update deferred locally by ' + error.reason : 'Message update deferred by Telegram rate limit');
      return 'rate_limited';
    }
    queue.log(`Failed to update message: ${error.message}`);
    return 'failed';
  }
}
