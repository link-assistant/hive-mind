// A connector supplies an authorized difference page. Neither a chat message
// ID nor an empty response is a substitute for the account's native cursor.
import { retryFloor } from '../../network/retry.mjs';
import { accountError, tdListener, channelReader } from './account-connectors.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOperations } from '../../network/operations.mjs';
import { backoff, networkFailure } from '../../network/policy.mjs';
import { boundedProbe } from '../../runtime/probe-deadline.mjs';

const dispositions = new Set(['filtered', 'unsupported', 'unauthorized', 'cancelled', 'no-reply']);
export const accountFingerprint = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const lost = () => new Error('Another owner controls account intake');

export function accountIntake({ db, transaction, now, retentionDays, account, service, enqueue, validRoute, recover, client, invoke }) {
  db.exec(`CREATE TABLE IF NOT EXISTS account_streams(
 account INTEGER PRIMARY KEY, service TEXT, cursor TEXT, owner TEXT, until INTEGER, seen INTEGER, fault TEXT);
 CREATE TABLE IF NOT EXISTS account_channels(account INTEGER,channel INTEGER,pts INTEGER,owner TEXT,until INTEGER,seen INTEGER,fault TEXT,PRIMARY KEY(account,channel));
 CREATE TABLE IF NOT EXISTS account_events(
 operation TEXT PRIMARY KEY,account INTEGER,chat INTEGER,topic INTEGER,msg INTEGER,received INTEGER,
 fingerprint TEXT,state TEXT,parts INTEGER DEFAULT 0);
 CREATE INDEX IF NOT EXISTS account_pending ON account_events(account,state,received);`);
  db.prepare('INSERT OR IGNORE INTO account_streams(account,service,until) VALUES(?,?,0)').run(account, service);
  if (db.prepare('SELECT service FROM account_streams WHERE account=?').get(account).service !== service) throw new Error('Telegram account transport changed during recovery');
  const inbound = 'inbox-' + service;
  const handlers = createOperations({
    db,
    transaction,
    now,
    onChange(row) {
      if (row.status !== 'confirmed') return;
      let { parts, disposition, result } = JSON.parse(row.receipt);
      // Keep the handler receipt, but never send a partial or misrouted reply.
      if (!parts.every(params => validRoute(row.operation, params))) {
        parts = [];
        disposition = 'missing';
      }
      if (parts.length) enqueue(row.operation, parts);
      db.prepare('UPDATE account_events SET state=?,parts=? WHERE operation=?').run(disposition, parts.length, row.operation);
      // Keep the result and intent transactionally. The outbox owns the only
      // remaining copy of the message bodies once handling has completed.
      db.prepare("UPDATE network_operations SET intent='null',receipt=? WHERE service=? AND owner=? AND operation=?").run(JSON.stringify({ result, disposition }), inbound, String(account), row.operation);
    },
  });
  function capture(event) {
    if (typeof event?.id !== 'string' || !event.id || !Number.isSafeInteger(event.chat) || !Number.isSafeInteger(event.topic ?? 0) || (event.message != null && !Number.isSafeInteger(event.message)) || event.body == null) throw new Error('Invalid account event');
    const operation = accountFingerprint([account, event.id]);
    const fingerprint = accountFingerprint(event);
    const added = db.prepare("INSERT OR IGNORE INTO account_events(operation,account,chat,topic,msg,received,fingerprint,state) VALUES(?,?,?,?,?,?,?,'pending')").run(operation, account, event.chat, event.topic ?? 0, event.message ?? null, now(), fingerprint);
    if (added.changes) handlers.enqueue({ service: inbound, owner: account, operation, part: 0, intent: event });
    else if (db.prepare('SELECT fingerprint FROM account_events WHERE operation=?').get(operation).fingerprint !== fingerprint) throw new Error('Conflicting account event identity');
  }
  async function poll(receive, parent) {
    const owner = randomUUID();
    const lease = db.prepare('UPDATE account_streams SET owner=?,until=? WHERE account=? AND until<=? RETURNING cursor').get(owner, now() + 35000, account, now());
    if (!lease) {
      const stream = db.prepare('SELECT until FROM account_streams WHERE account=? AND owner IS NULL').get(account);
      if (stream?.until > now()) throw Object.assign(new Error('Account intake deferred'), { parameters: { retry_after: (stream.until - now()) / 1000 } });
      throw lost();
    }
    const timeout = AbortSignal.timeout(30000);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    try {
      const page = await boundedProbe('Telegram account updates', () => receive({ account, cursor: JSON.parse(lease.cursor), signal }), signal);
      if (!Array.isArray(page?.updates) || page.updates.length > 1000 || page.cursor == null) throw new Error('Invalid account page');
      transaction(() => {
        if (!db.prepare('UPDATE account_streams SET cursor=?,seen=?,fault=NULL,until=0 WHERE account=? AND owner=? AND until>?').run(JSON.stringify(page.cursor), now(), account, owner, now()).changes) throw lost();
        for (const event of page.updates) {
          signal.throwIfAborted();
          capture(event);
        }
        signal.throwIfAborted();
      });
    } catch (error) {
      const failure = accountError(error);
      const at = now();
      db.prepare("UPDATE account_streams SET fault=CASE WHEN fault='gap' THEN fault ELSE ? END,owner=NULL,until=? WHERE account=? AND owner=? AND until>?").run(error instanceof AccountGap ? 'gap' : networkFailure(failure).code, at + retryFloor(failure, at), account, owner, at);
      throw error;
    }
  }
  function outcome(value, required) {
    const parts = value?.parts ?? [];
    if (!Array.isArray(parts) || (parts.length && value.disposition)) throw new Error('Invalid account outcome');
    const disposition = parts.length ? 'replies' : dispositions.has(value?.disposition) ? value.disposition : required ? 'missing' : 'no-reply';
    return { status: 'confirmed', receipt: { parts, disposition, result: value?.result } };
  }
  async function processPage({ handle, reconcile, replyPolicy, signal }) {
    if (typeof handle !== 'function') return;
    const context = entry => ({ account, event: entry.intent, operation: entry.operation, attempt: entry.attempt, signal: entry.signal });
    const adapter = {
      async apply(entry) {
        // A handler may already have performed an external action before
        // failing, even on a DNS error from a later call.
        try {
          return { outcome: await handle(context(entry)) };
        } catch (error) {
          return { interrupted: true, error };
        }
      },
      async verify(entry, reply) {
        if (reply?.interrupted) throw accountError(reply.error);
        const proof = reply ?? (await reconcile?.(context(entry)));
        if (!reply && proof?.status === 'absent') return { status: 'absent' };
        if (!reply && proof?.status !== 'confirmed') return { status: 'unknown' };
        return outcome(proof.outcome, replyPolicy?.(entry.intent) ?? true);
      },
    };
    await Promise.all(handlers.due(inbound, account).map(row => handlers.run(row, adapter, signal)));
  }
  function prune() {
    const cutoff = now() - retentionDays * 86400000;
    // Keep the digest as a tombstone for a late redelivery.
    transaction(() => {
      const owner = String(account);
      const entries = db
        .prepare(
          `SELECT operation FROM account_events e WHERE account=? AND received<? AND state NOT IN ('pending','missing','retired')
        AND NOT EXISTS (SELECT 1 FROM network_operations n WHERE n.service=? AND n.owner=? AND n.operation=e.operation AND n.status!='confirmed') LIMIT 100`
        )
        .all(account, cutoff, service, owner);
      if (!entries.length) return;
      const remove = db.prepare('DELETE FROM network_operations WHERE service IN (?,?) AND owner=? AND operation=?');
      const retire = db.prepare("UPDATE account_events SET state='retired' WHERE operation=?");
      for (const { operation } of entries) {
        remove.run(service, inbound, owner, operation);
        retire.run(operation);
      }
    });
  }
  function supplyReply(id, parts) {
    return transaction(() => {
      const operation = accountFingerprint([account, id]);
      if (!db.prepare("UPDATE account_events SET state='replies',parts=? WHERE operation=? AND state='missing'").run(parts.length, operation).changes) return false;
      enqueue(operation, parts);
      return true;
    });
  }
  async function sync(options = {}) {
    const { receive, signal } = options;
    signal?.throwIfAborted();
    try {
      if (receive) await poll(receive, signal);
    } finally {
      if (!signal?.aborted) {
        await processPage(options);
        await recover(signal);
        prune();
      }
    }
  }
  async function start(options) {
    const { signal } = options;
    if (!signal || (!options.receive && !options.handle)) throw new Error('Account intake needs a signal and connector or handler');
    let failures = 0;
    while (!signal.aborted) {
      let delay = 5000;
      try {
        // eslint-disable-next-line no-await-in-loop -- one difference page at a time
        await sync(options);
        failures = 0;
      } catch (error) {
        if (signal.aborted) break;
        if (!failures) console.warn('[intake] Account reconciliation interrupted', networkFailure(accountError(error)).code);
        delay = Math.min(2147483647, backoff(++failures, { base: 3000, after: retryFloor(accountError(error), now()) }));
      }
      // eslint-disable-next-line no-await-in-loop -- cancellable retry delay
      await sleep(delay, undefined, { signal }).catch(error => {
        if (!signal.aborted) throw error;
      });
    }
  }
  const context = { db, transaction, now, account, capture };
  const connector = service === 'account-tdl' ? { listen: tdListener({ ...context, client }) } : { syncChannel: channelReader({ ...context, invoke }) };
  return { sync, start, supplyReply, ...connector };
}

export function accountHealth(db, now) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_events'").get()) return;
  const streams = db.prepare('SELECT service,seen,fault,max(0,?-seen) ageMs,CASE WHEN owner IS NULL AND until>? THEN until END retryAt FROM account_streams').all(now, now);
  const inbound = db
    .prepare(
      `SELECT e.state,n.status,n.reason,count(*) total,min(received) oldest,max(attempts) attempts,min(ready) next FROM account_events e
    JOIN account_streams s USING(account) JOIN network_operations n ON n.service='inbox-'||s.service AND n.owner=cast(e.account AS TEXT) AND n.operation=e.operation
    GROUP BY e.state,n.status,n.reason`
    )
    .all();
  const scopes = db
    .prepare(
      `SELECT min(e.rowid) scope,max(msg) seen,max(CASE WHEN state!='pending' THEN msg END) processed,
      sum(CASE WHEN state IN ('pending','missing') OR (state='replies' AND parts>(SELECT count(*) FROM network_operations n WHERE n.service=s.service AND n.owner=cast(e.account AS TEXT) AND n.operation=e.operation AND status='confirmed')) THEN 1 ELSE 0 END) unresolved
    FROM account_events e JOIN account_streams s USING(account) GROUP BY e.account,chat,topic`
    )
    .all();
  const channels = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_channels'").get() ? db.prepare('SELECT rowid scope,seen,fault,max(0,?-seen) ageMs,CASE WHEN owner IS NULL AND until>? THEN until END retryAt FROM account_channels').all(now, now) : [];
  return { streams, channels, inbound, scopes, pending: scopes.reduce((n, row) => n + row.unresolved, 0) };
}

function checkedCursor(state, previous) {
  const result = {};
  for (const key of ['pts', 'qts', 'date', 'seq']) {
    const n = state?.[key];
    if (!Number.isSafeInteger(n) || n < (previous?.[key] ?? 0)) throw new Error('Invalid account cursor');
    result[key] = n;
  }
  return result;
}

// Read only the authorized session's global update stream. Channel-specific
// history requires its own permission and cursor. Never reset on a gap.
export function differenceReader(invoke, normalize) {
  if (typeof normalize !== 'function') throw new Error('Account event normalizer required');
  return async ({ cursor, signal }) => {
    if (cursor === null) {
      const state = await invoke({ method: 'updates.getState', params: {} }, { signal });
      return { cursor: checkedCursor(state), updates: [] };
    }
    const { pts, qts, date } = checkedCursor(cursor);
    const diff = await invoke({ method: 'updates.getDifference', params: { pts, qts, date, pts_limit: 100, qts_limit: 100 } }, { signal });
    const tag = String(diff?._ ?? diff?.className).toLowerCase();
    if (tag === 'updates.differencetoolong') throw new AccountGap();
    if (tag === 'updates.differenceempty') return { cursor: checkedCursor({ pts, qts, date: diff.date, seq: diff.seq }, cursor), updates: [] };
    if (!['updates.difference', 'updates.differenceslice'].includes(tag)) throw new Error('Invalid account difference');
    const next = tag === 'updates.difference' ? diff.state : (diff.intermediate_state ?? diff.intermediateState);
    const updates = [];
    for (const [group, items] of [
      ['message', diff.new_messages ?? diff.newMessages],
      ['encrypted', diff.new_encrypted_messages ?? diff.newEncryptedMessages],
      ['update', diff.other_updates ?? diff.otherUpdates],
    ]) {
      if (!Array.isArray(items) || items.length + updates.length > 1000) throw new Error('Invalid account page');
      for (const item of items) {
        if (String(item?._ ?? item?.className).toLowerCase() === 'updatechanneltoolong') throw new AccountGap();
        updates.push(normalize(item, group));
      }
    }
    return { cursor: checkedCursor(next, cursor), updates };
  };
}

class AccountGap extends Error {
  constructor() {
    super('Telegram account gap requires an authorized history source');
  }
}
