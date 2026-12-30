// The Bot API acknowledges everything below the requested offset. Only use
// cursors saved *after* the receipt transaction, never a webhook update ID,
// a message ID, or a caller's guess at the last update.
import { randomUUID } from 'node:crypto';
import { boundedProbe } from '../../runtime/probe-deadline.mjs';
import { networkFailure } from '../../network/policy.mjs';
import { retryFloor } from '../../network/retry.mjs';

// Telegraf sleeps without observing shutdown. Recheck long waits in short
// slices, while enforcing the full deadline in SQLite across owners.
const deferred = ms => Object.assign(new Error('Telegram poll deferred'), { name: 'FetchError', code: 'POLL_BACKOFF', parameters: { retry_after: Math.min(30, Math.ceil(ms / 1000)) } });

const retention = 86400000;
export function pollingState(db, now, transaction) {
  const owner = randomUUID();
  db.exec('CREATE TABLE IF NOT EXISTS poll_leases(bot INTEGER PRIMARY KEY,owner TEXT,generation INTEGER,until INTEGER)');
  const busy = () => Object.assign(new Error('Another intake owns polling'), { name: 'FetchError', code: 'POLL_OWNER' });
  const release = bot => db.prepare('UPDATE poll_leases SET until=0 WHERE bot=? AND owner=?').run(bot, owner);
  const active = new Set();
  db.exec('CREATE TABLE IF NOT EXISTS blind_intervals(bot INTEGER,start INTEGER,end INTEGER,PRIMARY KEY(bot,start))');
  db.exec('CREATE TABLE IF NOT EXISTS polls(bot INTEGER PRIMARY KEY,offset INTEGER,at INTEGER,disconnected INTEGER,gap INTEGER)');
  db.exec('CREATE TABLE IF NOT EXISTS poll_backoff(bot INTEGER PRIMARY KEY,retryAt INTEGER)');
  const get = bot => db.prepare('SELECT * FROM polls WHERE bot=?').get(bot);
  function offset(bot) {
    const row = get(bot);
    // Update IDs can be reseeded after a long silence. Ask for everything
    // still retained instead of applying an obsolete upper bound.
    const last = db.prepare('SELECT at FROM checkpoints WHERE bot=?').get(bot);
    return row?.at != null && last && now() - last.at < retention && now() - row.at < retention ? row.offset : 0;
  }
  async function poll(bot, call, args, capture, onPoll = () => {}) {
    if (active.has(bot)) throw busy();
    const claim = transaction(() => {
      const remaining = db.prepare('SELECT retryAt FROM poll_backoff WHERE bot=?').get(bot)?.retryAt - now();
      if (remaining > 0) throw deferred(remaining);
      return db.prepare(`INSERT INTO poll_leases VALUES(?,?,1,?) ON CONFLICT(bot) DO UPDATE SET owner=excluded.owner,generation=generation+1,until=excluded.until WHERE owner=excluded.owner OR until<=? RETURNING generation`).get(bot, owner, now() + 75000, now());
    });
    if (!claim) throw busy();
    active.add(bot);
    const parent = args[1]?.signal;
    const controller = new AbortController();
    const stop = () => controller.abort();
    if (parent?.aborted) stop();
    else parent?.addEventListener?.('abort', stop, { once: true });
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(65000)]);
    try {
      return await request(bot, call, args, capture, onPoll, claim.generation, signal);
    } catch (error) {
      // A received batch can still fail validation or persistence. Invalidate
      // earlier health without advancing its cursor or touching a successor.
      if (!parent?.aborted && error.code !== 'POLL_OWNER') {
        try {
          db.prepare('UPDATE polls SET disconnected=? WHERE bot=? AND disconnected IS NULL AND EXISTS(SELECT 1 FROM poll_leases WHERE bot=? AND owner=? AND generation=? AND until>?)').run(now(), bot, bot, owner, claim.generation, now());
        } catch (secondary) {
          console.warn('[intake] Could not invalidate polling health', secondary.code || secondary.name);
        }
      }
      throw error;
    } finally {
      active.delete(bot);
      parent?.removeEventListener?.('abort', stop);
      if (!args[0]?.timeout || parent?.aborted) release(bot);
    }
  }
  poll.release = release;
  async function request(bot, call, args, capture, onPoll, generation, signal) {
    const [options = {}, ...rest] = args;
    const assertOwner = () => {
      if (!db.prepare('SELECT 1 FROM poll_leases WHERE bot=? AND owner=? AND generation=? AND until>?').get(bot, owner, generation, now())) throw busy();
    };
    const cursor = offset(bot);
    let batch;
    try {
      batch = await boundedProbe('Telegram poll', () => call('getUpdates', { ...options, offset: cursor }, { ...rest[0], signal }), AbortSignal.timeout(65000));
      if (!Array.isArray(batch)) throw new SyntaxError('Incomplete update batch');
    } catch (error) {
      const fault = networkFailure(error, { received: error instanceof SyntaxError });
      const delay = fault.retry ? retryFloor(error, now()) : 0;
      if (rest[0]?.signal?.aborted && !delay) throw error;
      const code = (error.response?.error_code ?? error.code) === 409 ? 'polling conflict, check for a second receiver using this token' : error.name === 'AbortError' ? 'unexpected abort' : fault.code;
      transaction(() => {
        assertOwner();
        if (delay) db.prepare('INSERT OR REPLACE INTO poll_backoff VALUES(?,?)').run(bot, now() + delay);
        if (get(bot)?.disconnected == null) {
          // A failed first request starts an outage, never a successful poll.
          db.prepare('INSERT INTO polls VALUES(?,?,NULL,?,NULL) ON CONFLICT(bot) DO UPDATE SET disconnected=excluded.disconnected').run(bot, cursor, now());
          console.warn('[intake] Telegram polling interrupted', code);
        }
      });
      if (!fault.retry && error.name !== 'AbortError') throw error;
      // Telegraf also treats an unexpected AbortError as a deliberate stop.
      if (delay) throw deferred(delay);
      throw Object.assign(new Error('Telegram poll interrupted'), { name: 'FetchError', code });
    }
    const reconnected = transaction(() => {
      assertOwner();
      const previous = get(bot);
      const at = now();
      const since = previous?.at ?? previous?.disconnected;
      const gap = since != null && at - since >= retention;
      if (gap) {
        db.prepare('INSERT OR IGNORE INTO blind_intervals VALUES(?,?,?)').run(bot, since, at);
        db.prepare('INSERT OR IGNORE INTO history_boundaries VALUES(?,?)').run(bot, since);
        console.warn('[intake] Telegram retention exceeded. Earlier updates cannot be verified.');
      }
      capture(batch);
      db.prepare('DELETE FROM poll_backoff WHERE bot=?').run(bot);
      // Telegraf performs one final limit=1 read on shutdown without
      // dispatching it. Let the next owner see that update again.
      const next = options.limit === 1 || !batch.length ? cursor : Math.max(cursor, ...batch.map(update => update.update_id + 1));
      db.prepare('INSERT INTO polls VALUES(?,?,?,NULL,?) ON CONFLICT(bot) DO UPDATE SET offset=excluded.offset,at=excluded.at,disconnected=NULL,gap=coalesce(excluded.gap,gap)').run(bot, next, at, gap ? at : null);
      return previous?.disconnected != null;
    });
    if (reconnected) console.info('[intake] Telegram polling recovered');
    await onPoll(reconnected);
    return batch;
  }
  return poll;
}
export function pollingHealth(db, now) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='polls'").get()) return [];
  const waits = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='poll_backoff'").get();
  const rows = 'SELECT offset,at,disconnected,gap,max(0,?-coalesce(at,disconnected)) ageMs,';
  return db.prepare(rows + (waits ? 'retryAt FROM polls LEFT JOIN poll_backoff USING(bot)' : 'NULL retryAt FROM polls')).all(now);
}
