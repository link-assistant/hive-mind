// The Bot API acknowledges everything below the requested offset. Only use
// cursors saved *after* the receipt transaction, never a webhook update ID,
// a message ID, or a caller's guess at the last update.
import { networkFailure } from '../../network/policy.mjs';

const retention = 86400000;
export function pollingState(db, now) {
  db.exec('CREATE TABLE IF NOT EXISTS polls(bot INTEGER PRIMARY KEY,offset INTEGER,at INTEGER,disconnected INTEGER,gap INTEGER)');
  const get = bot => db.prepare('SELECT * FROM polls WHERE bot=?').get(bot);
  function offset(bot) {
    const row = get(bot);
    // Update IDs can be reseeded after a long silence. Ask for everything
    // still retained instead of applying an obsolete upper bound.
    const last = db.prepare('SELECT at FROM checkpoints WHERE bot=?').get(bot);
    return row && last && now() - last.at < retention && now() - row.at < retention ? row.offset : 0;
  }
  async function poll(bot, call, args, capture, onPoll) {
    const [options = {}, ...rest] = args;
    const cursor = offset(bot);
    let batch;
    try {
      batch = await call('getUpdates', { ...options, offset: cursor }, ...rest);
      if (!Array.isArray(batch)) throw new SyntaxError('Incomplete update batch');
    } catch (error) {
      if (rest[0]?.signal?.aborted) throw error;
      const fault = networkFailure(error, { received: error instanceof SyntaxError });
      const code = error.name === 'AbortError' ? 'unexpected abort' : fault.code;
      if (!fault.retry && error.name !== 'AbortError') throw error;
      const prior = get(bot);
      if (!prior?.disconnected) {
        db.prepare('INSERT INTO polls VALUES(?,?,?, ?,NULL) ON CONFLICT(bot) DO UPDATE SET disconnected=excluded.disconnected').run(bot, cursor, now(), now());
        console.warn('[intake] Telegram polling interrupted', code);
      }
      // Telegraf treats every AbortError as a deliberate stop. Its polling
      // loop already retries FetchError and the Bot API's own 429 and 5xx.
      if (error.response?.error_code) throw error;
      throw Object.assign(new Error('Telegram poll interrupted'), { name: 'FetchError', code });
    }
    capture(batch);
    const previous = get(bot);
    const at = now();
    const gap = previous && at - previous.at >= retention;
    if (gap) console.warn('[intake] Telegram retention exceeded. Earlier updates cannot be verified.');
    // Telegraf performs one final limit=1 read on shutdown without
    // dispatching it. Let the next owner see that update again.
    const next = options.limit === 1 || !batch.length ? cursor : Math.max(cursor, ...batch.map(update => update.update_id + 1));
    db.prepare('INSERT INTO polls VALUES(?,?,?,NULL,?) ON CONFLICT(bot) DO UPDATE SET offset=excluded.offset,at=excluded.at,disconnected=NULL,gap=coalesce(excluded.gap,gap)').run(bot, next, at, gap ? at : null);
    if (previous?.disconnected) console.info('[intake] Telegram polling recovered');
    onPoll(Boolean(previous?.disconnected));
    return batch;
  }
  return poll;
}
export function pollingHealth(db, now) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='polls'").get()) return [];
  return db.prepare('SELECT offset,at,disconnected,gap,max(0,?-at) ageMs FROM polls').all(now);
}
