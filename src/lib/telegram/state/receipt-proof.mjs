// Telegram has no Bot API lookup by client request ID. An independently
// verified receipt can resolve an ambiguous send, never authorize a resend.
import { createHash } from 'node:crypto';

export function matchesMessage(message, payload, edit = false) {
  if (!Number.isSafeInteger(message?.message_id) || message.message_id <= 0) return false;
  if (edit && payload.message_id && message.message_id !== payload.message_id) return false;
  if (message.chat && message.chat.id !== payload.chat_id) return false;
  if (payload.message_thread_id && message.message_thread_id != null && message.message_thread_id !== payload.message_thread_id) return false;
  return !payload.business_connection_id || message.business_connection_id == null || message.business_connection_id === payload.business_connection_id;
}

function request({ service, owner, operation, part, intent, checkpoint }) {
  const method = intent.method ?? 'sendMessage';
  const payload = intent.payload ?? intent;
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
  const query = request(entry);
  if (!query) return;
  const messages = await read({ ...query, signal: entry.signal });
  if (Array.isArray(messages) && messages.length === query.count && messages.length > 0 && new Set(messages).size === messages.length && messages.every(id => Number.isSafeInteger(id) && id > 0)) return messages;
}

export function noticeEntry(row) {
  return { service: 'notice', owner: row.bot, operation: row.id, part: 0, intent: { method: row.method, payload: JSON.parse(row.payload) } };
}

// For local, authorized inspection only. Do not publish the operation hashes.
export function unverified(db, bot) {
  const rows = [];
  function add(entry) {
    const probe = request(entry);
    if (probe) rows.push({ key: probe.key, method: probe.method, part: entry.part, service: entry.service });
  }
  for (const row of db.prepare("SELECT service,owner,operation,part,intent,checkpoint FROM network_operations WHERE service IN ('telegram','bot-api') AND status='verify' AND (? IS NULL OR owner=?)").iterate(bot ?? null, String(bot))) add({ ...row, intent: JSON.parse(row.intent), checkpoint: JSON.parse(row.checkpoint) });
  for (const row of db.prepare('SELECT * FROM outgoing WHERE next=? AND (? IS NULL OR bot=?)').iterate(Number.MAX_SAFE_INTEGER, bot ?? null, bot ?? null)) add(noticeEntry(row));
  return rows;
}
