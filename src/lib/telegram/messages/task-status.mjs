import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';
import { matchesMessage } from '../state/receipt-proof.mjs';
import { deliveryContext } from '../delivery.mjs';
import { isTelegramFormattingError, stripTelegramMarkdown, TELEGRAM_TEXT_LIMIT } from './telegram-safe-reply.mjs';

// A task has a single persistent reply. Keep the outcome, actionable links
// and recovery commands ahead of verbose diagnostics when space runs out.
export function taskStatus(text, plain = false) {
  if (!text?.trim()) throw new Error('Empty task status');
  if (!plain && text.length <= TELEGRAM_TEXT_LIMIT) return { text, parse_mode: 'Markdown' };
  const body = stripTelegramMarkdown(text);
  if (body.length <= TELEGRAM_TEXT_LIMIT) return { text: body };
  const lines = body.split('\n');
  const priority = new Set(lines.slice(1).filter(line => /https?:\/\/|\/resume\b|hive-manager|^⚠|^(?:Exited|Detected) at:|execution|session/i.test(line) && line.length <= 1024));
  let footer = '\n…';
  for (const line of priority) {
    if (footer.length + line.length + 1 > TELEGRAM_TEXT_LIMIT - 512) continue;
    footer += '\n' + line;
  }
  const prefix = lines.filter((line, index) => !index || !priority.has(line)).join('\n');
  return {
    text:
      prefix
        .slice(0, TELEGRAM_TEXT_LIMIT - footer.length)
        .replace(/[\uD800-\uDBFF]$/, '')
        .trimEnd() + footer,
  };
}

export async function editTaskStatus(telegram, chatId, messageId, inlineMessageId, text, options = {}) {
  if (!messageId) throw new Error('Missing Telegram task card');
  const sanitized = await sanitizeForPublication(text);
  const edit = async plain => {
    const card = taskStatus(sanitized, plain);
    if (card.parse_mode && options.parse_mode === 'MarkdownV2') card.parse_mode = 'MarkdownV2';
    const extra = { ...options, parse_mode: card.parse_mode };
    for (const key of ['verbose', 'locale', 'fallbackLocale', 'message_thread_id', 'reply_to_message_id', 'reply_parameters']) delete extra[key];
    if (!card.parse_mode) delete extra.parse_mode;
    // The global formatting wrapper can split messages. We already applied
    // publication filtering and own the single permitted plain-text retry.
    const response = await deliveryContext.run({ ...deliveryContext.getStore(), formatted: true }, () => telegram.editMessageText(chatId, messageId, inlineMessageId, card.text, extra));
    if (!matchesMessage(response, { ...card, chat_id: chatId, message_id: messageId, message_thread_id: options.message_thread_id, business_connection_id: extra.business_connection_id }, true, 'editMessageText')) throw new Error('Invalid Telegram task receipt');
    return response;
  };
  try {
    return await edit(false);
  } catch (error) {
    if (sanitized.length > TELEGRAM_TEXT_LIMIT || !isTelegramFormattingError(error)) throw error;
    return edit(true);
  }
}
