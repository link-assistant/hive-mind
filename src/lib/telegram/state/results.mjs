// The lookup owns computation. This adapter owns only its saved result.
// Telegram can converge by editing a known ID. sendMessage has no client
// idempotency key or history lookup, so an unknown send stays unresolved.
import { taskStatus } from '../messages/task-status.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { matchesMessage, confirmedMessages, renderedPayload } from './receipt-proof.mjs';
import { createOperations } from '../../network/operations.mjs';
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';
import { splitTelegramMessageText, isTelegramFormattingError } from '../messages/telegram-safe-reply.mjs';
import { deliveryContext, deliveryId, deliveryOutcome, recordDelivery } from '../delivery.mjs';

const blocked = Symbol('uneditable task');
const isCompletion = entry => String(entry.operation).startsWith('completion-');
const unchanged = Symbol('unchanged');
const service = 'telegram';
export function createResultQueue({ db, transaction, now, readReceipt }) {
  const operations = createOperations({
    db,
    transaction,
    now,
    onChange(row) {
      const delivery = row.status === 'confirmed' ? (db.prepare("SELECT 1 FROM network_operations WHERE service=? AND owner=? AND operation=? AND status!='confirmed'").get(service, row.owner, row.operation) ? 'pending' : 'delivered') : row.status === 'verify' ? 'uncertain' : row.status === 'ready' ? 'pending' : row.status;
      db.prepare('UPDATE receipts SET delivery=? WHERE bot=? AND id=?').run(delivery, row.owner, row.operation);
      if (delivery === 'delivered') db.prepare("UPDATE network_operations SET intent='null' WHERE service=? AND owner=? AND operation=?").run(service, row.owner, row.operation);
    },
  });
  db.exec("CREATE TRIGGER IF NOT EXISTS forget_results AFTER DELETE ON receipts BEGIN DELETE FROM network_operations WHERE service='telegram' AND owner=cast(old.bot AS TEXT) AND operation=cast(old.id AS TEXT); END;");
  // Session notifications share Telegram pacing and the delivery journal,
  // but have no incoming command to replay. Use a disjoint non-numeric ID.
  async function completion(bot, send, session, info, text, signal) {
    if (!info.messageId) return { pending: 'missing' };
    const target = [session, info.executionUuid, info.startTime, info.killRecoveryAttempts || 0, info.chatId, info.messageId, info.messageThreadId, ...(info.businessConnectionId ? [info.businessConnectionId] : [])];
    if (info.completionRevision) target.push({ revision: info.completionRevision });
    const identify = fields => 'completion-' + createHash('sha256').update(JSON.stringify(fields)).digest('hex');
    const legacy = identify(target);
    // Keep first launches and old snapshots addressable. An existing pending
    // delivery from before the upgrade still owns its original receipt.
    const key = { service, owner: bot, operation: info.launchAttempt > 1 ? identify([...target, { attempt: info.launchAttempt }]) : legacy, part: 0 };
    if (info.completionDelivery && info.completionDelivery !== 'confirmed' && key.operation !== legacy && !operations.get(key) && operations.get({ ...key, operation: legacy })) key.operation = legacy;
    const id = key.operation;
    if (text == null && !operations.get(key)) return { pending: 'missing' };
    if (!operations.get(key)) {
      const card = taskStatus(await sanitizeForPublication(text));
      transaction(() => {
        if (operations.get(key)) return;
        const end = typeof info.endedAt === 'number' ? info.endedAt : Date.parse(info.endedAt);
        const timing = { endedAt: Number.isFinite(end) ? end : undefined, observedAt: Number.isSafeInteger(info.observedAt) ? info.observedAt : undefined, queuedAt: now() };
        operations.enqueue({ ...key, intent: { timing, correlation: randomUUID(), chat_id: info.chatId, ...(info.businessConnectionId && { business_connection_id: info.businessConnectionId }), reply_to_message_id: info.replyToMessageId, message_thread_id: info.messageThreadId, message_id: info.messageId, ...card } });
      });
    }
    await deliver(bot, send, { id, signal });
    const pending = db.prepare("SELECT status FROM network_operations WHERE service=? AND owner=? AND operation=? AND status!='confirmed' ORDER BY part LIMIT 1").get(service, String(bot), id);
    if (pending) return { pending: pending.status };
    return JSON.parse(operations.get(key).receipt);
  }
  async function save(bot, id, attempt, placeholder, text) {
    const chunks = splitTelegramMessageText(await sanitizeForPublication(text));
    if (!chunks.length) throw new Error('Empty lookup result');
    return transaction(() => {
      const target = db.prepare("SELECT chat,topic,msg,business FROM receipts LEFT JOIN telegram_routes USING(bot,id) WHERE bot=? AND id=? AND state='reading' AND attempts=?").get(bot, id, attempt);
      if (!target) return false;
      for (const [part, chunk] of chunks.entries()) {
        operations.enqueue({ service, owner: bot, operation: id, part, intent: { correlation: randomUUID(), chat_id: target.chat, ...(target.business && { business_connection_id: target.business }), reply_to_message_id: target.msg, ...(target.topic && { message_thread_id: target.topic }), ...(part === 0 && placeholder && { message_id: placeholder }), text: chunk, parse_mode: 'Markdown' } });
      }
      db.prepare("UPDATE receipts SET state='handled',body=NULL,delivery='pending',reason=NULL WHERE bot=? AND id=?").run(bot, id);
      return true;
    });
  }
  // Commit the host receipt and Telegram delivery obligation together.
  function issueResult(bot, id, text) {
    const target = db.prepare("SELECT chat,topic,msg,business,message FROM receipts LEFT JOIN telegram_routes USING(bot,id) LEFT JOIN progress_cards USING(bot,id) WHERE bot=? AND id=? AND state='ambiguous' AND reason='verify task issue'").get(bot, id);
    if (!target) return;
    operations.enqueue({ service, owner: bot, operation: id, part: 0, intent: { correlation: randomUUID(), chat_id: target.chat, ...(target.business && { business_connection_id: target.business }), reply_to_message_id: target.msg, ...(target.topic && { message_thread_id: target.topic }), ...(target.message && { message_id: target.message }), text, disable_web_page_preview: true } });
    db.prepare("UPDATE receipts SET state='handled',body=NULL,delivery='pending',reason=NULL WHERE bot=? AND id=?").run(bot, id);
  }
  async function deliver(bot, send, { id, signal } = {}) {
    const adapter = {
      async verify(entry, reply) {
        const intent = renderedPayload(entry.intent, entry.checkpoint);
        const { checkpoint } = entry;
        if (reply === blocked || (isCompletion(entry) && (entry.part || !intent.message_id || checkpoint?.direct))) return { status: 'blocked', code: 'task-card' };
        if (reply === undefined && readReceipt) {
          const messages = await confirmedMessages(entry, readReceipt);
          if (messages) return { status: 'confirmed', receipt: { message_id: messages[0] } };
        }
        const edit = intent.message_id && !checkpoint?.direct;
        if (!reply) return { status: edit ? 'replayable' : 'unknown' };
        if (reply.next) return { status: 'partial', checkpoint: reply.next };
        if (edit && reply === unchanged) return { status: 'confirmed', receipt: { message_id: intent.message_id } };
        if (matchesMessage(reply, intent, edit, edit ? 'editMessageText' : 'sendMessage', bot)) return { status: 'confirmed', receipt: { message_id: reply.message_id } };
        return { status: 'unknown' };
      },
      async apply(entry) {
        const { checkpoint, attempt, signal: attemptSignal } = entry;
        const intent = renderedPayload(entry.intent, entry.checkpoint);
        // An older journal may still contain continuation sends or a send
        // checkpoint after an edit refusal. Never execute those on upgrade.
        if (isCompletion(entry) && (entry.part || !intent.message_id || checkpoint?.direct)) return blocked;
        const { correlation = deliveryId(), timing, ...payload } = intent;
        if (checkpoint?.direct) delete payload.message_id;
        const edit = Boolean(payload.message_id);
        if (edit) {
          delete payload.reply_to_message_id;
          delete payload.message_thread_id;
        }
        const method = edit ? 'editMessageText' : 'sendMessage';
        const started = Date.now();
        if (timing && process.env.HIVE_MIND_NETWORK_DEBUG === '1') console.info('[completion-queue]', JSON.stringify({ correlation, attempt, endedAt: timing.endedAt, observedAt: timing.observedAt, queuedAt: timing.queuedAt, dequeuedAt: now() }));
        return deliveryContext.run({ stage: 'result', durable: true, id: correlation, signal: attemptSignal }, async () => {
          try {
            const result = await send(method, payload, { signal: attemptSignal });
            recordDelivery(method, matchesMessage(result, intent, edit, method, bot) ? 'acknowledged' : 'uncertain', { attempt, started, verbose: true });
            return result;
          } catch (error) {
            const outcome = deliveryOutcome(error);
            recordDelivery(method, outcome, { attempt, started, error });
            if (edit && outcome === 'unchanged') return unchanged;
            if (edit && outcome === 'uneditable') return isCompletion(entry) ? blocked : { next: { ...checkpoint, direct: true } };
            if (outcome === 'refused' && isTelegramFormattingError(error) && !checkpoint?.plain) return { next: { ...checkpoint, plain: true } };
            throw error;
          }
        });
      },
    };
    // Each dispatch rechecks eligibility under the writer lock. Keep a
    // throttled destination from blocking unrelated operations.
    for (let round = 0; round < 8 && !signal?.aborted; round++) {
      const batch = operations.due(service, bot, id);
      if (!batch.length) break;
      // eslint-disable-next-line no-await-in-loop -- one confirmed part unlocks its successor
      await Promise.all(batch.map(row => operations.run(row, adapter, signal)));
    }
    if (id != null) return db.prepare('SELECT delivery FROM receipts WHERE bot=? AND id=?').get(bot, id)?.delivery === 'delivered';
  }
  function summary(bot) {
    const row = db.prepare(`SELECT count(*) pending, sum(status='verify') verifying, sum(status='blocked') blocked, min(CASE WHEN status!='blocked' THEN max(ready,lease) END) next FROM network_operations WHERE service=? AND owner=? AND status!='confirmed' AND part=(SELECT min(part) FROM network_operations p WHERE p.service=network_operations.service AND p.owner=network_operations.owner AND p.operation=network_operations.operation AND p.status!='confirmed')`).get(service, String(bot));
    return row.pending ? { ...row } : null;
  }
  return { save, issueResult, deliver, completion, summary, wake: bot => operations.wake(service, bot) };
}
