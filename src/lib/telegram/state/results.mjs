// The lookup owns computation. This adapter owns only its saved result.
// Telegram can converge by editing a known ID. sendMessage has no client
// idempotency key or history lookup, so an unknown send stays unresolved.
import { createOperations } from '../../network/operations.mjs';
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';
import { splitTelegramMessageText, stripTelegramMarkdown, isTelegramFormattingError } from '../messages/telegram-safe-reply.mjs';
import { deliveryContext, deliveryId, deliveryOutcome, recordDelivery } from '../delivery.mjs';

const service = 'telegram';
export function createResultQueue({ db, transaction, now }) {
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
  async function save(bot, id, attempt, placeholder, text) {
    const chunks = splitTelegramMessageText(await sanitizeForPublication(text));
    if (!chunks.length) throw new Error('Empty lookup result');
    return transaction(() => {
      const target = db.prepare("SELECT chat,topic,msg FROM receipts WHERE bot=? AND id=? AND state='reading' AND attempts=?").get(bot, id, attempt);
      if (!target) return false;
      for (const [part, chunk] of chunks.entries()) {
        operations.enqueue({ service, owner: bot, operation: id, part, intent: { chat_id: target.chat, reply_to_message_id: target.msg, ...(target.topic && { message_thread_id: target.topic }), ...(part === 0 && placeholder && { message_id: placeholder }), text: chunk, parse_mode: 'Markdown' } });
      }
      db.prepare("UPDATE receipts SET state='handled',body=NULL,delivery='pending',reason=NULL WHERE bot=? AND id=?").run(bot, id);
      return true;
    });
  }
  async function deliver(bot, send, { id, signal } = {}) {
    const adapter = {
      verify({ intent, checkpoint }, reply) {
        const edit = intent.message_id && !checkpoint?.direct;
        if (!reply) return { status: edit ? 'replayable' : 'unknown' };
        if (reply.next) return { status: 'partial', checkpoint: reply.next };
        if (reply.message_id && (!edit || reply.message_id === intent.message_id) && (!reply.chat || reply.chat.id === intent.chat_id)) return { status: 'confirmed', receipt: { message_id: reply.message_id } };
        return { status: 'unknown' };
      },
      async apply({ intent, checkpoint, signal: attemptSignal }) {
        const payload = { ...intent };
        if (checkpoint?.direct) delete payload.message_id;
        if (checkpoint?.plain) {
          delete payload.parse_mode;
          payload.text = stripTelegramMarkdown(payload.text);
        }
        const edit = Boolean(payload.message_id);
        if (edit) delete payload.reply_to_message_id;
        const method = edit ? 'editMessageText' : 'sendMessage';
        const started = Date.now();
        const correlation = deliveryId();
        return deliveryContext.run({ stage: 'result', durable: true, id: correlation, signal: attemptSignal }, async () => {
          try {
            const result = await send(method, payload, { signal: attemptSignal });
            recordDelivery(method, result?.message_id ? 'acknowledged' : 'uncertain', { started, verbose: true });
            return result;
          } catch (error) {
            const outcome = deliveryOutcome(error);
            recordDelivery(method, outcome, { started, error });
            if (edit && outcome === 'unchanged') return { message_id: payload.message_id };
            if (edit && outcome === 'uneditable') return { next: { ...checkpoint, direct: true } };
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
  return { save, deliver, wake: bot => operations.wake(service, bot) };
}
