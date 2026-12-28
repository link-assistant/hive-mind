/**
 * Error handling for Telegram updates.
 *
 * One handler serves two callers: Telegraf's `bot.catch` (errors thrown while
 * an update is handled) and the background jobs that command handlers hand
 * their slow work to (see lib/telegram/background-task.mjs). Both report the
 * error and tell the user in the chat the update came from.
 *
 * @module telegram-update-error.lib
 * @see https://github.com/link-assistant/hive-mind/issues/3206
 */

import { t, resolveLocaleFromTelegramCtx } from '../i18n/i18n.mjs';
import { extractCommandFromText } from './messages/telegram-message-filters.mjs';
import { isTelegramFormattingError, isTelegramMessageTooLongError, safeReply as defaultSafeReply } from './messages/telegram-safe-reply.mjs';
import { isTelegramRateLimitError } from './rate-limit.mjs';
import { deliveryCode, deliveryOutcome, deliveryId } from './delivery.mjs';

/**
 * Telegraf rejects an update that runs longer than `handlerTimeout` with
 * `TimeoutError: Promise timed out after <n> milliseconds`. The handler keeps
 * running; only the polling loop stops waiting for it.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isTelegrafHandlerTimeoutError(error) {
  if (!error || typeof error !== 'object') return false;
  const message = typeof error.message === 'string' ? error.message : '';
  if (!/^Promise timed out after \d+ milliseconds$/.test(message)) return false;
  return error.name === 'TimeoutError' || error.constructor?.name === 'TimeoutError' || error.name === 'Error';
}

export function buildUpdateErrorMessage(error, ctx, { locale = resolveLocaleFromTelegramCtx(ctx) } = {}) {
  const delivery = isTelegramFormattingError(error) || isTelegramMessageTooLongError(error) || error?.on?.method === 'sendMessage' || error?.on?.method === 'editMessageText';
  return t(delivery ? 'telegram.failure_delivery' : 'telegram.failure_request', {}, { locale });
}

export function createUpdateErrorHandler({ verbose = false, reportError = () => {}, resolveLocale = resolveLocaleFromTelegramCtx, safeReply = defaultSafeReply, logger = console } = {}) {
  return async function handleUpdateError(error, ctx) {
    if (isTelegrafHandlerTimeoutError(error)) {
      logger.warn('[telegram-bot] Update is still being handled after Telegraf handlerTimeout. Polling continues.');
      return;
    }
    const command = extractCommandFromText(ctx?.message?.text)?.command;
    const telegramContext = { command: /^[a-z_]{1,32}$/i.test(command || '') ? '/' + command : undefined, correlation: deliveryId(), code: deliveryCode(error) };
    logger.error('[telegram-bot] Update failed', telegramContext);
    try {
      reportError(new Error('Telegram update failed'), { telegramContext });
    } catch {
      logger.error('[telegram-bot] Could not report update error', telegramContext);
    }
    // A missing response is not proof of non-delivery. Never send another
    // notification for a potentially delivered write or an exhausted 429.
    if (!ctx?.reply || isTelegramRateLimitError(error) || [401, 403].includes(telegramContext.code) || (deliveryOutcome(error) === 'uncertain' && (error?.on?.method || error?.name === 'FetchError' || error?.code === 'ECONNRESET'))) return;
    const locale = resolveLocale(ctx);
    const text = buildUpdateErrorMessage(error, ctx, { locale });
    const options = { reply_to_message_id: ctx.message?.message_id, ...(ctx.message?.message_thread_id != null && { message_thread_id: ctx.message.message_thread_id }) };
    try {
      await safeReply(ctx, text, { ...options, fallbackLocale: locale, verbose });
    } catch (replyError) {
      logger.error('[telegram-bot] Error notification failed', { correlation: telegramContext.correlation, code: deliveryCode(replyError) });
      if (!isTelegramFormattingError(replyError) && deliveryOutcome(replyError) !== 'unsent') return;
      try {
        await ctx.reply(text, options);
      } catch (fallbackError) {
        logger.error('[telegram-bot] Plain notification failed', { correlation: telegramContext.correlation, code: deliveryCode(fallbackError) });
      }
    }
  };
}
