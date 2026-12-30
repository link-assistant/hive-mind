import { sanitizeForPublication } from '../logging/sanitize/token-sanitization.mjs';
import { editTaskStatus, taskStatus } from './messages/task-status.mjs';
import { matchesMessage } from './state/receipt-proof.mjs';
import { networkFailure } from '../network/policy.mjs';
import { t, resolveLocaleFromTelegramCtx } from '../i18n/i18n.mjs';
import { deliveryContext, deliveryId, deliveryOutcome, recordDelivery } from './delivery.mjs';
import { buildTelegramFormattingFallbackText, TELEGRAM_TEXT_LIMIT, safeReply, safeSendMessage, safeEditMessageText, isTelegramMessageNotModifiedError } from './messages/telegram-safe-reply.mjs';

function route(ctx) {
  const thread = ctx.message?.message_thread_id;
  return { ...(ctx.message?.business_connection_id && { business_connection_id: ctx.message.business_connection_id }), reply_to_message_id: ctx.message?.message_id, ...(thread != null && { message_thread_id: thread }) };
}

// Never race the progress send against the result. The governor propagates
// the short deadline through admission, retry waits and the actual HTTP call.
export async function beginProgress(ctx, text, options = {}, reply = safeReply, parent) {
  const receipt = { chat: ctx.chat, message_thread_id: ctx.message?.message_thread_id };
  const started = Date.now();
  const id = deliveryId();
  const deadline = AbortSignal.timeout(5000);
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  try {
    const result = await deliveryContext.run({ stage: 'progress', id, signal }, () => reply(ctx, text, { ...route(ctx), ...options }));
    if (matchesMessage(result, { chat_id: ctx.chat?.id, ...route(ctx) }, false, 'sendMessage', ctx.botInfo?.id)) {
      await ctx.intake?.progressCard?.(result);
      return { ...receipt, ...result };
    }
  } catch (error) {
    recordDelivery('progress', deliveryOutcome(error), { error, id, started });
  }
  return receipt;
}

// Even a short enough Markdown card can overflow when the localized
// formatting warning is added. Start in plain text in that case.
export async function beginTaskProgress(ctx, text, options = {}, reply = safeReply, parent) {
  const sanitized = await sanitizeForPublication(text);
  const card = taskStatus(sanitized, buildTelegramFormattingFallbackText(sanitized, options).length > TELEGRAM_TEXT_LIMIT);
  const checkedReply = async (context, body, extra) => {
    // Capture the actual request after preflight or a formatting refusal.
    // A plausible fallback is not evidence that we used that fallback.
    let expected = { text: body, ...extra };
    const target =
      reply === safeReply
        ? {
            chat: context.chat,
            reply(chunk, fields) {
              expected = { text: chunk, ...fields };
              return context.reply(chunk, fields);
            },
          }
        : context;
    const response = await reply(target, body, extra);
    if (!matchesMessage(response, { ...expected, chat_id: context.chat.id }, false, 'sendMessage', context.botInfo?.id)) throw new Error('Invalid opening task card receipt');
    return response;
  };
  return beginProgress(ctx, card.text, { ...options, parse_mode: card.parse_mode }, checkedReply, parent);
}

// Return a receipt for subsequent updates. Only a known refusal of the
// original edit or proof that it never left the client permits a direct send.
export async function updateProgress(ctx, receipt, text, options = {}, { taskCard = false, edit = taskCard ? editTaskStatus : safeEditMessageText, reply = safeReply, signal, stage = 'result' } = {}) {
  if (signal?.aborted || (taskCard && !receipt.message_id)) return false;
  const id = deliveryId();
  const started = Date.now();
  return deliveryContext.run({ id, stage, signal }, async () => {
    const delivered = (outcome = 'delivered') => {
      recordDelivery(stage, outcome, { started, id, verbose: true });
      return true;
    };
    const { message_thread_id: thread, business_connection_id: business } = route(ctx);
    try {
      if (receipt.message_id) {
        try {
          const edited = await edit(ctx.telegram, receipt.chat.id, receipt.message_id, undefined, text, { ...options, ...(business && { business_connection_id: business }), ...(thread != null && { message_thread_id: thread }) });
          if (!matchesMessage(edited, { chat_id: ctx.chat?.id, ...route(ctx), message_id: receipt.message_id }, true, 'editMessageText', ctx.botInfo?.id)) return false;
          return delivered();
        } catch (error) {
          if (isTelegramMessageNotModifiedError(error)) return delivered('unchanged');
          if (taskCard || !['uneditable', 'unsent'].includes(deliveryOutcome(error)) || signal?.aborted) throw error;
        }
      }
      const target = { ...route(ctx), ...options };
      const result = ctx.reply || reply !== safeReply ? await reply(ctx, text, target) : await safeSendMessage(ctx.telegram, receipt.chat.id, text, target);
      if (!matchesMessage(result, { chat_id: ctx.chat?.id, ...route(ctx) }, false, 'sendMessage', ctx.botInfo?.id)) return false;
      Object.assign(receipt, result);
      if (stage === 'progress') await ctx.intake?.progressCard?.(result);
      return delivered();
    } catch (error) {
      recordDelivery(stage, deliveryOutcome(error), { error, id, started });
      return false;
    }
  });
}

export async function runLookup(ctx, operation, lookup, { locale = resolveLocaleFromTelegramCtx(ctx), verbose = false, signal, reply, edit } = {}) {
  if (signal?.aborted) return false;
  const intake = ctx.intake;
  if (intake?.beginLookup && !(await intake.beginLookup())) return false;
  const progress = t(operation === 'limits' ? 'telegram.fetching_limits' : 'telegram.gathering_version', {}, { locale });
  // A confirmed membership notice already occupies this request's reply
  // slot. An edit response need not repeat its original reply metadata.
  const notice = await intake?.notice?.();
  const receipt = notice || intake?.resumeLookup ? { chat: ctx.chat, message_id: notice } : await beginProgress(ctx, progress, { fallbackLocale: locale }, reply, signal);
  if (receipt.message_id) await intake?.lookupProgress?.(receipt.message_id);
  if (signal?.aborted) return false;
  const started = Date.now();
  let result;
  try {
    result = await lookup();
  } catch (error) {
    if (intake?.waitLookup && (networkFailure(error).retry || signal?.aborted)) {
      await intake.waitLookup(1000 * (error?.response?.parameters?.retry_after || 0));
      recordDelivery(operation, 'waiting', { error, started });
      return false;
    }
    recordDelivery(operation, 'lookup_failed', { error, started });
    result = t(operation === 'limits' ? 'telegram.failure_limits' : 'telegram.failure_version', {}, { locale });
  }
  if (intake?.deliverResult) return intake.deliverResult(receipt.message_id, result, signal);
  return updateProgress(ctx, receipt, result, { fallbackLocale: locale, verbose }, { reply, edit, signal });
}
