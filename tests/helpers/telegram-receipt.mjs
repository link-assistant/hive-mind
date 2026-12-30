import { parseTelegramLegacyMarkdown } from '../../src/lib/telegram/messages/telegram-markdown-validator.mjs';

// Model the Message fields returned by the Bot API, including UTF-16 offsets.
export function receiptText(payload) {
  if (payload.text == null) return {};
  const { text, entities } = payload.parse_mode === 'Markdown' ? parseTelegramLegacyMarkdown(payload.text) : payload;
  return entities ? { text, entities } : { text };
}
