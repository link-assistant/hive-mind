// Account for envelope processing separately from command work. Only pending
// non-command events need a second body. Never duplicate authentication text.
import { parseTelegramCommandPrefix } from '../messages/telegram-command-text.mjs';
import { isTelegramTargetBadRequestError, stripTelegramMarkdown } from '../messages/telegram-safe-reply.mjs';
import { matchesEvent, matchesMessage, confirmedMessages, validMediaGroup } from './receipt-proof.mjs';
import { bindAcknowledgement } from './acknowledgements.mjs';
import { uploadStore } from './uploads.mjs';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { deliveryContext } from '../delivery.mjs';
import { createOperations } from '../../network/operations.mjs';

// Compare the wire representations, independent of JSON property order.
export const sameUpdate = (body, update) => isDeepStrictEqual(JSON.parse(body), JSON.parse(JSON.stringify(update)));
const supported = new Set(['message', 'edited_message', 'my_chat_member', 'chat_member', 'callback_query']);
const unchanged = Symbol('unchanged');
const retryPlain = Symbol('retry without markup');
const required = new Set(['sendContact', 'sendLocation', 'sendVenue', 'sendPoll', 'sendDice', 'sendVideoNote', 'sendInvoice', 'sendGame', 'copyMessage', 'forwardMessage', 'editMessageMedia', 'editMessageCaption', 'sendMessage', 'sendPhoto', 'sendDocument', 'sendVideo', 'sendAudio', 'sendVoice', 'sendMediaGroup', 'sendAnimation', 'sendSticker', 'editMessageText', 'editMessageReplyMarkup', 'answerCallbackQuery']);
const receiptOf = (method, result, payload, bot) => {
  if (method === 'answerCallbackQuery') return result === true && payload.callback_query_id ? { accepted: true } : undefined;
  if ((method === 'sendMediaGroup') !== Array.isArray(result)) return;
  const messages = Array.isArray(result) ? result : [result];
  if (method === 'sendMediaGroup' && (!validMediaGroup(payload.media) || messages.length !== payload.media.length)) return;
  if (messages.length && messages.every(m => matchesMessage(m, payload, method.startsWith('edit'), method, bot)) && new Set(messages.map(m => m.message_id)).size === messages.length) return { messages: messages.map(m => m.message_id) };
  if (method.startsWith('editMessage') && (result === unchanged || (result === true && payload.inline_message_id))) return { accepted: true };
};
export function createEvents(db, transaction, now, retentionDays, readReceipt) {
  db.exec(`
 CREATE TABLE IF NOT EXISTS telegram_events(bot INTEGER,id INTEGER,kind TEXT,chat INTEGER,topic INTEGER,msg INTEGER,received INTEGER,state TEXT,reason TEXT,body TEXT,required INTEGER,PRIMARY KEY(bot,id));
 CREATE TABLE IF NOT EXISTS telegram_routes(bot INTEGER,id INTEGER,callback TEXT,business TEXT,PRIMARY KEY(bot,id));
 CREATE TRIGGER IF NOT EXISTS forget_route AFTER DELETE ON telegram_events BEGIN
 DELETE FROM telegram_routes WHERE bot=old.bot AND id=old.id;
 END;
 CREATE INDEX IF NOT EXISTS event_pending ON telegram_events(bot,state,received);
 CREATE TRIGGER IF NOT EXISTS event_processed AFTER UPDATE OF state ON telegram_events
 WHEN new.state IN ('complete','ignored') AND new.kind IN ('message','edited_message') AND new.chat IS NOT NULL AND new.msg IS NOT NULL BEGIN
 INSERT INTO processed VALUES(new.bot,new.chat,new.topic,new.msg)
 ON CONFLICT(bot,chat,topic) DO UPDATE SET msg=max(msg,excluded.msg);
 END;
 CREATE TABLE IF NOT EXISTS telegram_acceptance(bot INTEGER,id INTEGER,method TEXT,receipt TEXT,at INTEGER);
 CREATE INDEX IF NOT EXISTS acceptance_lookup ON telegram_acceptance(bot,id);
 CREATE TRIGGER IF NOT EXISTS forget_event AFTER DELETE ON telegram_events BEGIN
 DELETE FROM telegram_acceptance WHERE bot=old.bot AND id=old.id;
 END;`);
  const uploads = uploadStore(db, now);
  function commandDelivery(row, id, chat) {
    if (id == null || chat == null) return;
    // A later queued part cannot hide an earlier lost response. Keep the
    // command's handler state independent of its aggregate delivery state.
    const first = db.prepare("SELECT status FROM network_operations WHERE service='bot-api' AND owner=? AND operation=? AND status!='confirmed' ORDER BY part LIMIT 1").get(String(row.owner), row.operation);
    const delivery = !first ? 'delivered' : first.status === 'verify' ? 'uncertain' : first.status === 'ready' ? 'pending' : first.status;
    db.prepare("UPDATE receipts SET delivery=? WHERE bot=? AND id=? AND chat=? AND state!='reading' AND NOT EXISTS(SELECT 1 FROM outgoing WHERE bot=? AND id=?)").run(delivery, row.owner, id, chat, row.owner, id);
  }
  const operations = createOperations({
    db,
    transaction,
    now,
    onChange: row => {
      const { id, method, payload, tokens } = JSON.parse(row.intent);
      commandDelivery(row, id, payload.chat_id);
      if (row.status !== 'confirmed') return;
      if (tokens) uploads.remove(tokens);
      const token = payload.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data;
      if (token?.startsWith('hm:') && method === 'sendMessage') bindAcknowledgement(db, row.owner, token, payload, JSON.parse(row.receipt).messages[0]);
      if (id != null) accept(row.owner, id, method, JSON.parse(row.receipt), payload.chat_id);
      db.prepare("UPDATE network_operations SET intent='null' WHERE service=? AND owner=? AND operation=? AND part=?").run(row.service, row.owner, row.operation, row.part);
    },
  });
  function complete(bot, id) {
    const pending = db.prepare("SELECT 1 FROM network_operations WHERE service='bot-api' AND owner=? AND operation=? AND status!='confirmed'").get(String(bot), 'event-' + id);
    return !pending && db.prepare('SELECT 1 FROM telegram_acceptance WHERE bot=? AND id=? AND receipt IS NOT NULL').get(bot, id);
  }
  function accept(bot, id, method, receipt, chat = null) {
    if (!receipt) return;
    db.prepare("UPDATE receipts SET state='handled',body=NULL,reason=NULL WHERE bot=? AND id=? AND (? IS NULL OR chat=?) AND state='claimed' AND NOT EXISTS(SELECT 1 FROM outgoing WHERE bot=? AND id=?)").run(bot, id, chat, chat, bot, id);
    db.prepare('INSERT INTO telegram_acceptance VALUES(?,?,?,?,?)').run(bot, id, method, JSON.stringify(receipt), now());
    if (complete(bot, id)) db.prepare("UPDATE telegram_events SET state='complete',reason='Telegram accepted',body=NULL WHERE bot=? AND id=? AND state='missing' AND reason='required reply outstanding'").run(bot, id);
  }
  function capture(bot, update, command) {
    const kinds = Object.keys(update).filter(key => key !== 'update_id');
    if (kinds.length > 1) throw new Error('Ambiguous Telegram update identity');
    const kind = kinds[0] || 'unknown';
    const message = update.message || update.edited_message || update.callback_query?.message;
    const sensitive = parseTelegramCommandPrefix(message?.text)?.command === 'auth';
    const visible = supported.has(kind) && (!sensitive || command);
    const status = command ? 'command' : visible ? 'pending' : 'ignored';
    const reason = visible ? null : sensitive ? 'authentication input withheld' : 'unsupported update';
    const { update_id: id } = update;
    const route = [visible ? kind : 'other', message?.chat?.id ?? null, message?.message_thread_id ?? 0, message?.message_id ?? null];
    const callback = update.callback_query?.id ?? null;
    const business = message?.business_connection_id ?? null;
    const inserted = db.prepare('INSERT OR IGNORE INTO telegram_events VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(bot, id, ...route, now(), status, reason, status === 'pending' ? JSON.stringify(update) : null, Number(command || kind === 'callback_query'));
    if (inserted.changes) db.prepare('INSERT INTO telegram_routes VALUES(?,?,?,?)').run(bot, id, callback, business);
    else {
      const prior = db.prepare('SELECT kind,chat,topic,msg,callback,business,body FROM telegram_events LEFT JOIN telegram_routes USING(bot,id) WHERE bot=? AND id=?').get(bot, id);
      if (!isDeepStrictEqual([prior.kind, prior.chat, prior.topic, prior.msg, prior.callback, prior.business], [...route, callback, business]) || (prior.body && !sameUpdate(prior.body, update))) throw new Error('Telegram update identity changed');
    }
  }
  function due(bot) {
    uploads.prune();
    const cutoff = now() - retentionDays * 86400000;
    db.prepare("DELETE FROM acknowledgements WHERE bot=? AND state='acknowledged' AND next<?").run(bot, cutoff);
    db.prepare("DELETE FROM network_operations WHERE rowid IN (SELECT rowid FROM network_operations n WHERE service='bot-api' AND owner=? AND status='confirmed' AND floor<? AND NOT EXISTS(SELECT 1 FROM network_operations other WHERE other.service=n.service AND other.owner=n.owner AND other.operation=n.operation AND other.status!='confirmed') LIMIT 100)").run(String(bot), cutoff);
    db.prepare("DELETE FROM telegram_events WHERE rowid IN (SELECT rowid FROM telegram_events WHERE bot=? AND received<? AND state IN ('complete','ignored','command') AND NOT EXISTS(SELECT 1 FROM receipts r WHERE r.bot=telegram_events.bot AND r.id=telegram_events.id) LIMIT 100)").run(bot, cutoff);
    return db
      .prepare("SELECT body FROM telegram_events WHERE bot=? AND state='pending' ORDER BY received,id LIMIT 10")
      .all(bot)
      .map(row => JSON.parse(row.body));
  }
  const finish = (bot, id, reason) => db.prepare("UPDATE telegram_events SET state='ignored',body=NULL,reason=? WHERE bot=? AND id=? AND state='processing'").run(reason, bot, id);
  async function handle(bot, update, ctx, next, policy) {
    const id = update.update_id;
    const mustReply = policy?.(ctx) ?? Boolean(update.callback_query);
    if (!db.prepare("UPDATE telegram_events SET state='processing',required=? WHERE bot=? AND id=? AND state='pending'").run(Number(mustReply), bot, id).changes) return;
    ctx.operationId = 'telegram-' + bot + '-' + id;
    ctx.noReply = () => finish(bot, id, 'handler declined reply');
    try {
      const result = await next();
      if (complete(bot, id)) db.prepare("UPDATE telegram_events SET state='complete',reason='Telegram accepted',body=NULL WHERE bot=? AND id=? AND state='processing'").run(bot, id);
      else if (mustReply) db.prepare("UPDATE telegram_events SET state='missing',reason='required reply outstanding' WHERE bot=? AND id=? AND state='processing'").run(bot, id);
      else finish(bot, id, 'no reply required');
      return result;
    } catch (error) {
      db.prepare("UPDATE telegram_events SET state='missing',reason='handler interrupted' WHERE bot=? AND id=? AND state='processing'").run(bot, id);
      throw error;
    }
  }
  // For Bot API operations outside the command and lookup outboxes. Keep
  // each native method, all JSON parameters and the original event linkage.
  function adapter(send, immediate) {
    return {
      destination: ({ intent }) => intent.payload.chat_id,
      async verify(entry, result) {
        const { intent } = entry;
        if (result === undefined && readReceipt) {
          const messages = await confirmedMessages(entry, readReceipt);
          if (messages) return { status: 'confirmed', receipt: { messages } };
        }
        if (result === retryPlain) return { status: 'partial', checkpoint: { plain: true } };
        const receipt = receiptOf(intent.method, result, intent.payload, entry.owner);
        if (receipt) return { status: 'confirmed', receipt };
        return { status: intent.method.startsWith('editMessage') && result === undefined ? 'replayable' : 'unknown' };
      },
      async apply({ intent, checkpoint, signal }) {
        const payload = { ...intent.payload };
        const field = typeof payload.caption === 'string' ? 'caption' : 'text';
        if (checkpoint?.plain) {
          delete payload.parse_mode;
          delete payload.entities;
          delete payload.caption_entities;
          payload[field] = stripTelegramMarkdown(payload[field]);
        }
        try {
          const result = await deliveryContext.run({ durable: true, stage: 'response', updateId: intent.id, signal }, () => send(intent.method, uploads.restore(payload, intent.tokens), { signal }));
          if (immediate) immediate.result = result;
          return result;
        } catch (error) {
          if (intent.method.startsWith('editMessage') && error.response?.error_code === 400 && /message is not modified/i.test(error.response.description)) return unchanged;
          // A refused parse mode is safe to replace. Persist the correction
          // on this part so later parts stay ordered and uploads survive.
          if (payload.parse_mode && payload[field] && error.response?.error_code === 400 && !isTelegramTargetBadRequestError(error)) return retryPlain;
          if (immediate) immediate.error = error;
          throw error;
        }
      },
    };
  }
  async function send(bot, id, call, method, payload = {}, ...args) {
    if (!required.has(method) || deliveryContext.getStore()?.stage) return call(method, payload, ...args);
    if (method === 'sendMediaGroup' && !validMediaGroup(payload.media)) throw new Error('Invalid Telegram media group size');
    const row = { service: 'bot-api', owner: bot, operation: id == null ? randomUUID() : 'event-' + id, part: 0 };
    // A notification to another destination needs its own ordering and
    // receipt, independent of the reply owed to the original sender.
    const original = id != null && db.prepare('SELECT e.kind,e.chat,e.topic,e.msg,r.callback,r.business,n.message notice FROM telegram_events e LEFT JOIN telegram_routes r USING(bot,id) LEFT JOIN notices n USING(bot,id) WHERE e.bot=? AND e.id=?').get(bot, id);
    const side = original && !matchesEvent(original, method, payload);
    if (side) row.operation += '-side-' + randomUUID();
    const replyId = side ? null : id;
    const immediate = {};
    const staged = await uploads.prepare(payload, args[0]?.signal);
    transaction(() => {
      row.part = db.prepare("SELECT coalesce(max(part)+1,0) n FROM network_operations WHERE service='bot-api' AND owner=? AND operation=?").get(String(bot), row.operation).n;
      uploads.commit(staged.tokens);
      operations.enqueue({ ...row, intent: { id: replyId, method, ...staged } });
      commandDelivery(row, replyId, payload.chat_id);
    });
    const transport = adapter(call, immediate);
    let status = await operations.run(row, transport, args[0]?.signal);
    if (status === 'ready' && operations.get(row)?.reason === 'partial') status = await operations.run(row, transport, args[0]?.signal);
    if (immediate.error) throw immediate.error;
    if (status !== 'confirmed') throw new Error('Telegram acceptance unresolved');
    return immediate.result ?? true;
  }
  async function recover(bot, call, signal) {
    const batch = operations.due('bot-api', bot);
    await Promise.all(batch.map(row => operations.run(row, adapter(call), signal)));
  }
  return { capture, handle, due, send, recover, accept, wake: bot => operations.wake('bot-api', bot) };
}
export function eventHealth(db, now) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='telegram_events'").get()) return;
  const inbound = db.prepare('SELECT kind,state,reason,count(*) total,min(received) oldest FROM telegram_events GROUP BY kind,state,reason').all();
  const scopes = db
    .prepare(
      `SELECT min(e.rowid) scope,max(e.msg) seen,max(CASE WHEN e.state IN ('complete','ignored') THEN e.msg ELSE p.msg END) processed,
    sum(e.state IN ('pending','missing','processing') OR coalesce(r.state IN ('pending','routing','reading','claimed','launching','ambiguous','expired'),0)) unresolved
    FROM telegram_events e LEFT JOIN processed p USING(bot,chat,topic) LEFT JOIN receipts r USING(bot,id) WHERE e.chat IS NOT NULL GROUP BY e.bot,e.chat,e.topic LIMIT 100`
    )
    .all();
  for (const scope of scopes) scope.coverage = scope.unresolved ? 'pending' : 'unknown';
  const unconfirmed = db.prepare('SELECT count(*) n FROM telegram_acceptance WHERE receipt IS NULL').get().n;
  const outbound = db.prepare("SELECT service,status,reason,count(*) total,max(attempts) attempts,min(ready) next FROM network_operations WHERE (service='bot-api' OR service LIKE 'account-%') AND status!='confirmed' GROUP BY service,status,reason").all();
  const accepted = db.prepare('SELECT count(*) n FROM telegram_acceptance WHERE receipt IS NOT NULL').get().n;
  const acknowledgements = db.prepare('SELECT state,count(*) total FROM acknowledgements GROUP BY state').all();
  return { acknowledgements, inbound, scopes, unconfirmed, outbound, accepted, pending: inbound.filter(r => ['processing', 'pending', 'missing'].includes(r.state)).reduce((n, r) => n + r.total, 0), recipientDelivery: 'unknown', read: 'unknown', at: now };
}
