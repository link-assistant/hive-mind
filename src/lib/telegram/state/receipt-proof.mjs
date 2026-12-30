// Telegram has no Bot API lookup by client request ID. An independently
// verified receipt can resolve an ambiguous send, never authorize a resend.
import { createHash } from 'node:crypto';

import { parseTelegramLegacyMarkdown, renderProgressMarkdownV2 } from '../messages/telegram-markdown-validator.mjs';
import { stripTelegramMarkdown } from '../messages/telegram-safe-reply.mjs';

export function renderedPayload(payload, checkpoint) {
  if (!checkpoint?.plain) return payload;
  const plain = { ...payload };
  const field = typeof plain.caption === 'string' ? 'caption' : 'text';
  plain[field] = stripTelegramMarkdown(plain[field]);
  for (const key of ['parse_mode', 'entities', 'caption_entities']) delete plain[key];
  return plain;
}

function matchesText(message, payload) {
  if (typeof payload.text !== 'string') return true;
  const expected = payload.parse_mode === 'Markdown' ? parseTelegramLegacyMarkdown(payload.text) : payload.parse_mode === 'MarkdownV2' ? renderProgressMarkdownV2(payload.text) : payload;
  if (expected.ok === false || typeof message.text !== 'string' || message.text !== expected.text) return false;
  const entities = message.entities ?? [];
  if (!Array.isArray(entities) || !Array.isArray(expected.entities ?? []) || entities.some(entity => !entity) || expected.entities?.some(entity => !entity)) return false;
  const same = (a, b) => a.type === b.type && a.offset === b.offset && a.length === b.length && a.url === b.url && a.user?.id === b.user?.id && a.custom_emoji_id === b.custom_emoji_id;
  // Telegram adds automatic URL/mention entities. Hidden destinations,
  // however, must match in both directions, even when labels are equal.
  return (expected.entities ?? []).every(want => entities.some(got => same(want, got))) && entities.every(got => !['text_link', 'text_mention'].includes(got.type) || expected.entities?.some(want => same(want, got)));
}

export function matchesMessage(message, payload, edit = false, method, bot, { independent = false, index = 0 } = {}) {
  if (!Number.isSafeInteger(message?.message_id) || message.message_id <= 0) return false;
  if (!matchesText(message, payload)) return false;
  // Captions on an album belong to the corresponding entry, not the envelope.
  const media = method === 'sendMediaGroup' ? payload.media?.[index] : method === 'editMessageMedia' ? payload.media : payload;
  if (typeof media?.caption === 'string' && method !== 'copyMessage') {
    const actual = { text: message.caption ?? '', entities: message.caption_entities };
    if (!matchesText(actual, { text: media.caption, parse_mode: media.parse_mode, entities: media.caption_entities })) return false;
  }
  if (edit && message.message_id !== payload.message_id) return false;
  const idOnly = method === 'copyMessage';
  if ((!idOnly || message.chat) && (payload.chat_id == null || message.chat?.id !== payload.chat_id)) return false;
  // A business account can be the visible author. Its sending bot is the
  // identity to verify. Independent evidence must explicitly identify a bot.
  const businessBot = message.sender_business_bot;
  if (businessBot && !message.business_connection_id) return false;
  const sender = businessBot ?? message.from;
  if (bot && sender && (sender.id !== Number(bot) || sender.is_bot === false)) return false;
  if ((independent || businessBot) && sender?.is_bot !== true) return false;
  // Edits address an immutable chat/message pair. Telegram does not take
  // a thread parameter for an edit, but a supplied thread must still match.
  if ((!edit || payload.message_thread_id != null) && (!idOnly || message.message_thread_id != null) && (message.message_thread_id ?? 0) !== (payload.message_thread_id ?? 0)) return false;
  if ((!idOnly || message.business_connection_id != null) && (message.business_connection_id ?? null) !== (payload.business_connection_id ?? null)) return false;
  const target = payload.reply_parameters?.message_id ?? payload.reply_to_message_id;
  const reply = message.reply_to_message;
  if (target != null && (!idOnly || reply) && reply?.message_id !== target) return false;
  if (reply?.chat && reply.chat.id !== (payload.reply_parameters?.chat_id ?? payload.chat_id)) return false;
  if (reply?.message_thread_id != null && reply.message_thread_id !== (message.message_thread_id ?? payload.message_thread_id ?? 0)) return false;
  return reply?.business_connection_id == null || reply.business_connection_id === payload.business_connection_id;
}

export function matchesEvent(original, method, payload) {
  if (original.kind === 'callback_query') return method === 'answerCallbackQuery' && Boolean(original.callback) && original.callback === payload.callback_query_id;
  if (method === 'answerCallbackQuery' || original.chat == null || original.chat !== payload.chat_id || (payload.business_connection_id ?? null) !== original.business) return false;
  if (method.startsWith('edit')) return original.notice != null && payload.message_id === original.notice;
  return (payload.message_thread_id ?? 0) === original.topic && (payload.reply_parameters?.chat_id ?? original.chat) === original.chat && (payload.reply_parameters?.message_id ?? original.msg) === original.msg && (payload.reply_to_message_id ?? original.msg) === original.msg;
}

export function validMediaGroup(media) {
  return Array.isArray(media) && media.length >= 2 && media.length <= 10;
}

export function receiptRequest({ service, owner, operation, part, intent, checkpoint }) {
  const method = intent.method ?? 'sendMessage';
  const payload = intent.payload ?? intent;
  if (method === 'sendMediaGroup' && !validMediaGroup(payload.media)) return;
  const bot = Number(owner);
  const chat = payload.chat_id;
  const topic = payload.message_thread_id || 0;
  if (!Number.isSafeInteger(chat) || !Number.isSafeInteger(topic) || !Number.isSafeInteger(bot)) return;
  if (method.startsWith('edit') || (service === 'telegram' && payload.message_id && !checkpoint?.direct)) return;
  const key = createHash('sha256')
    .update(JSON.stringify([service, bot, String(operation), part, intent, checkpoint ?? null]))
    .digest('hex');
  return { key, bot, chat, topic, method, count: method === 'sendMediaGroup' ? payload.media.length : 1 };
}

export async function confirmedMessages(entry, read) {
  if (!read) return;
  const query = receiptRequest(entry);
  if (!query) return;
  const messages = await read({ ...query, signal: entry.signal });
  if (Array.isArray(messages) && messages.length === query.count && messages.length > 0 && new Set(messages).size === messages.length && messages.every(id => Number.isSafeInteger(id) && id > 0)) return messages;
}

export function noticeEntry(row) {
  return { service: 'notice', owner: row.bot, operation: row.id, part: 0, intent: { method: row.method, payload: JSON.parse(row.payload) } };
}

// For local, authorized inspection only. Do not publish the operation hashes.
export function unverified(db, bot, privateReview = false) {
  const rows = [];
  function add(entry) {
    const probe = receiptRequest(entry);
    if (probe) rows.push(privateReview ? { ...probe, ...entry } : { key: probe.key, method: probe.method, part: entry.part, service: entry.service });
  }
  for (const row of db.prepare("SELECT service,owner,operation,part,intent,checkpoint FROM network_operations WHERE service IN ('telegram','bot-api') AND status='verify' AND (? IS NULL OR owner=?)").iterate(bot ?? null, String(bot))) add({ ...row, intent: JSON.parse(row.intent), checkpoint: JSON.parse(row.checkpoint) });
  for (const row of db.prepare('SELECT * FROM outgoing WHERE next=? AND (? IS NULL OR bot=?)').iterate(Number.MAX_SAFE_INTEGER, bot ?? null, bot ?? null)) add(noticeEntry(row));
  return rows;
}
