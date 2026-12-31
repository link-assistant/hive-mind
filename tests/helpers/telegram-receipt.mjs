import { parseTelegramLegacyMarkdown, renderProgressMarkdownV2 } from '../../src/lib/telegram/messages/telegram-markdown-validator.mjs';

// Model the Message fields returned by the Bot API, including UTF-16 offsets.
export function receiptText(payload) {
  if (payload.text == null) return {};
  const { text, entities } = payload.parse_mode === 'Markdown' ? parseTelegramLegacyMarkdown(payload.text) : payload.parse_mode === 'MarkdownV2' ? renderProgressMarkdownV2(payload.text) : payload;
  return entities ? { text, entities } : { text };
}

// Fixtures recording calls still need to model the actual API response.
// Preserve explicit fields supplied by a test, e.g. a reply or topic ID.
export function withEditReceipt(record) {
  return async (chatId, messageId, inline, text, options) => {
    const result = await record(chatId, messageId, inline, text, options);
    return { chat: { id: chatId }, message_id: messageId, business_connection_id: options?.business_connection_id, ...receiptText({ text, ...options }), ...(result && typeof result === 'object' ? result : {}) };
  };
}
