/** Persist routing decisions before Telegraf advances its polling offset.
 * Only unclaimed commands may be replayed. A crash after a claim needs
 * reconciliation with the queue or detached worker, never a blind replay.
 */
import { accountHealth } from './account-intake.mjs';
import { boundedProbe } from '../../runtime/probe-deadline.mjs';
import { acknowledgementStore } from './acknowledgements.mjs';
import { sameUpdate, createEvents, eventHealth } from './events.mjs';
import { accountOutbox, botTransport } from './adapters.mjs';
import { trustedArchive } from './archive.mjs';
import { matchesEvent, matchesMessage, unverified, confirmedMessages, noticeEntry } from './receipt-proof.mjs';
import { historyReader } from './history.mjs';
import { pollingHealth, pollingState } from './polling.mjs';
import { taskIssues } from './task-issues.mjs';
import { createResultQueue } from './results.mjs';
import { deliveryContext, deliveryOutcome } from '../delivery.mjs';
import { sqliteCode } from '../../runtime/sqlite-code.mjs';
import { startupEvidence, taskUuidPattern } from '../../cli/tasks/launch-failure.mjs';
import { scanIntakeLog } from './intake-log.mjs';
import { DatabaseSync } from 'node:sqlite';
import { constants, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { buildFixCommandArgs } from '../commands/telegram-fix-args.mjs';
import { parseAuthRequest } from '../commands/telegram-auth-command.mjs';
import { isForwardedOrReply } from '../messages/telegram-message-filters.mjs';
import { parseTelegramCommandPrefix } from '../messages/telegram-command-text.mjs';

// Match unresolved commands throughout their replay lifetime. The incident
// resend arrived about 25 minutes after the original lookup failed.
const inFlight = Number.MAX_SAFE_INTEGER;
const replayLifetime = 86400000;
const fileName = 'telegram-intake.sqlite';
const retryDelay = attempt => Math.round(Math.min(300000, 3000 * 2 ** Math.min(7, attempt)) * (1 + Math.random() / 4));
const messageOf = update => update.message || update.edited_message;

// The independent receiver never forwards raw authentication input. Only
// reconstruct values accepted by the command's closed action/provider lists.
// An invalid request becomes a usage request. Preserve private-chat checks.
function authEnvelope(update, mention) {
  const m = update.message;
  const { action, provider, error } = parseAuthRequest(m.text);
  const command = mention ? '/auth@' + mention : '/auth';
  const text = error ? command : command + ' --' + action + ' ' + provider;
  const message = {
    chat: { id: m.chat.id, type: m.chat.type },
    from: { id: m.from.id, is_bot: false },
    message_id: m.message_id,
    message_thread_id: m.message_thread_id,
    ...(m.business_connection_id && { business_connection_id: m.business_connection_id }),
    date: m.date,
    text,
    entities: [{ type: 'bot_command', offset: 0, length: command.length }],
  };
  return { update_id: update.update_id, message };
}

function report(db, now) {
  const unresolved = "state IN ('pending','routing','claimed','reading','launching','ambiguous','expired')";
  const stats = db.prepare(`SELECT count(*) pending,min(received) oldest FROM receipts WHERE ${unresolved}`).get();
  const preview = db.prepare(`SELECT rowid receipt,state,reason,attempts,queue,session,delivery,received,next FROM receipts WHERE ${unresolved} ORDER BY received LIMIT 40`).all();
  const recent = db.prepare('SELECT rowid receipt,state,reason,queue,session,delivery FROM receipts ORDER BY received DESC LIMIT 20').all();
  const trace = db.prepare('SELECT state,delivery,at FROM transitions WHERE receipt=? ORDER BY rowid DESC LIMIT 20');
  // A read-only manager can run against a journal from before this migration.
  const launches = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='receipt_launches'").get() && db.prepare('SELECT state,session,execution,stage,code,at FROM receipt_launches WHERE receipt=? ORDER BY rowid DESC LIMIT 6');
  const routes = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='routing_events'").get() && db.prepare('SELECT attempt,decision,retryAt,at FROM routing_events WHERE receipt=? ORDER BY rowid DESC LIMIT 10');
  for (const row of [...preview, ...recent]) {
    if (routes) row.routing = routes.all(row.receipt).reverse();
    row.trace = trace.all(row.receipt).reverse();
    if (launches) {
      row.launches = launches.all(row.receipt).reverse();
      row.execution = row.launches.at(-1)?.execution ?? null;
    }
  }
  const results = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='network_operations'").get() ? db.prepare("SELECT r.rowid receipt,CASE WHEN n.service='task-issue' THEN 'task-issue' WHEN n.operation LIKE 'completion-%' THEN 'completion' ELSE 'lookup' END kind,n.part,n.status,n.reason,n.attempts,n.ready,n.floor,n.lease FROM network_operations n LEFT JOIN receipts r ON r.bot=n.owner AND r.id=n.operation WHERE n.service IN ('telegram','task-issue') AND n.status!='confirmed' ORDER BY n.ready LIMIT 40").all() : [];
  const gaps = db.prepare('SELECT reason,count(*) AS count FROM clues GROUP BY reason').all();
  const polls = pollingHealth(db, now);
  const intervals = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='blind_intervals'").get() ? db.prepare("SELECT start,end,'unknown' coverage FROM blind_intervals ORDER BY start DESC LIMIT 40").all() : [];
  const unverifiable = polls.filter(row => row.gap || row.ageMs >= replayLifetime).length;
  if (unverifiable) gaps.push({ reason: 'polling beyond Telegram retention', count: unverifiable });
  const lag = db.prepare('SELECT count(*) AS topics, max(msg) AS lastProcessed FROM processed').get();
  return { accounts: accountHealth(db, now), events: eventHealth(db, now), intervals, polls, results, uncertain: db.prepare('SELECT count(*) n FROM outgoing WHERE next=?').get(inFlight).n, gaps, topics: lag.topics, lastProcessed: lag.lastProcessed, pending: stats.pending, oldestMs: stats.oldest ? now - stats.oldest : 0, preview, recent, checkpoints: db.prepare("SELECT high,at,max(0,? - at) ageMs,(SELECT count(*) FROM receipts r WHERE r.bot=c.bot AND r.id<=c.high AND r.state IN ('pending','routing','claimed','reading','launching','ambiguous','expired')) unresolvedThroughCheckpoint FROM checkpoints c").all(now), outgoing: db.prepare('SELECT count(*) n FROM outgoing WHERE next<?').get(inFlight).n };
}

export function intakeHealth(dir, { receipts = false } = {}) {
  let db;
  try {
    db = new DatabaseSync(join(dir, fileName), { readOnly: true });
    return receipts ? { unverified: unverified(db) } : report(db, Date.now());
  } catch {
    return { coverage: 'unavailable' };
  } finally {
    db?.close();
  }
}

export async function openIntake(dir, { now = Date.now, startedAt = 0, retentionDays = 7, buffered = false, readReceipt, issueProvider } = {}) {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 2) throw new Error('Receipt retention must cover at least two days');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, fileName);
  const fd = await open(file, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_CREAT, 0o600);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid())) throw new Error('Unsafe Telegram receipt store');
  } finally {
    await fd.close();
  }
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS receipts(bot INTEGER,id INTEGER,chat INTEGER,topic INTEGER,sender INTEGER,msg INTEGER,revision INTEGER,received INTEGER,intent TEXT,body TEXT,state TEXT,reason TEXT,attempts INTEGER DEFAULT 0,next INTEGER DEFAULT 0,queue TEXT,session TEXT,delivery TEXT,PRIMARY KEY(bot,id));
 CREATE INDEX IF NOT EXISTS due ON receipts(bot,state,next);
 CREATE INDEX IF NOT EXISTS intent ON receipts(bot,chat,topic,sender,intent);
 CREATE UNIQUE INDEX IF NOT EXISTS original ON receipts(bot,chat,msg,revision);
 CREATE TABLE IF NOT EXISTS transitions(receipt INTEGER,state TEXT,delivery TEXT,at INTEGER);
 CREATE INDEX IF NOT EXISTS by_receipt ON transitions(receipt);
 CREATE TRIGGER IF NOT EXISTS received AFTER INSERT ON receipts BEGIN
 INSERT INTO transitions VALUES(new.rowid,new.state,new.delivery,new.received);
 END;
 CREATE TRIGGER IF NOT EXISTS changed AFTER UPDATE ON receipts WHEN new.state<>old.state OR new.delivery IS NOT old.delivery BEGIN
 INSERT INTO transitions VALUES(new.rowid,new.state,new.delivery,unixepoch()*1000);
 DELETE FROM transitions WHERE receipt=new.rowid AND rowid NOT IN (SELECT rowid FROM transitions WHERE receipt=new.rowid ORDER BY rowid DESC LIMIT 20);
 END;
 CREATE TRIGGER IF NOT EXISTS forgotten AFTER DELETE ON receipts BEGIN
 DELETE FROM transitions WHERE receipt=old.rowid;
 END;
 CREATE TABLE IF NOT EXISTS routing_events(receipt INTEGER,attempt INTEGER,decision TEXT,retryAt INTEGER,at INTEGER);
 CREATE INDEX IF NOT EXISTS routing_receipt ON routing_events(receipt);
 CREATE TRIGGER IF NOT EXISTS record_routing AFTER UPDATE ON receipts WHEN old.state='routing' AND new.state<>'routing' BEGIN
 INSERT INTO routing_events VALUES(new.rowid,new.attempts,CASE WHEN new.state='claimed' THEN 'claimed' ELSE coalesce(new.reason,new.state) END,CASE WHEN new.state='pending' THEN new.next END,unixepoch()*1000);
 DELETE FROM routing_events WHERE receipt=new.rowid AND rowid NOT IN (SELECT rowid FROM routing_events WHERE receipt=new.rowid ORDER BY rowid DESC LIMIT 10);
 END;
 CREATE TRIGGER IF NOT EXISTS forget_routing AFTER DELETE ON receipts BEGIN DELETE FROM routing_events WHERE receipt=old.rowid; END;
 CREATE TABLE IF NOT EXISTS receipt_launches(receipt INTEGER,state TEXT,session TEXT,execution TEXT,stage TEXT,code TEXT,at INTEGER);
 CREATE INDEX IF NOT EXISTS launch_by_receipt ON receipt_launches(receipt);
 CREATE TRIGGER IF NOT EXISTS forget_launches AFTER DELETE ON receipts BEGIN
 DELETE FROM receipt_launches WHERE receipt=old.rowid;
 END;
 CREATE TABLE IF NOT EXISTS scans(bot INTEGER,file TEXT,position INTEGER,stamp REAL,PRIMARY KEY(bot,file));
 CREATE TABLE IF NOT EXISTS clues(bot INTEGER,id INTEGER,reason TEXT,PRIMARY KEY(bot,id));
 CREATE TABLE IF NOT EXISTS checkpoints(bot INTEGER PRIMARY KEY,high INTEGER,at INTEGER);
 CREATE TABLE IF NOT EXISTS edits(bot INTEGER,chat INTEGER,msg INTEGER,received INTEGER,PRIMARY KEY(bot,chat,msg));
 CREATE TABLE IF NOT EXISTS processed(bot INTEGER,chat INTEGER,topic INTEGER,msg INTEGER,PRIMARY KEY(bot,chat,topic));
 CREATE TRIGGER IF NOT EXISTS command_processed AFTER UPDATE OF state ON receipts
 WHEN new.state IN ('handled','queued','launched','failed','rejected','cancelled','duplicate') AND old.state<>new.state BEGIN
 INSERT INTO processed VALUES(new.bot,new.chat,new.topic,new.msg)
 ON CONFLICT(bot,chat,topic) DO UPDATE SET msg=max(msg,excluded.msg);
 END;
 CREATE TABLE IF NOT EXISTS retries(bot INTEGER,id INTEGER,details TEXT,PRIMARY KEY(bot,id));
 CREATE TRIGGER IF NOT EXISTS discard_retry AFTER DELETE ON receipts BEGIN
 DELETE FROM retries WHERE bot=old.bot AND id=old.id;
 END;
 CREATE TABLE IF NOT EXISTS notices(bot INTEGER,id INTEGER,message INTEGER,PRIMARY KEY(bot,id));
 CREATE TABLE IF NOT EXISTS progress_cards(bot INTEGER,id INTEGER,message INTEGER,PRIMARY KEY(bot,id));
 CREATE TRIGGER IF NOT EXISTS forget_progress_card AFTER DELETE ON receipts BEGIN
 DELETE FROM progress_cards WHERE bot=old.bot AND id=old.id;
 END;
 CREATE TABLE IF NOT EXISTS outgoing(bot INTEGER,id INTEGER,method TEXT,payload TEXT,next INTEGER,attempts INTEGER DEFAULT 0,PRIMARY KEY(bot,id));
 CREATE TRIGGER IF NOT EXISTS retire_pending_notice AFTER UPDATE ON receipts
 WHEN old.state IN ('pending','routing') AND new.state NOT IN ('pending','routing') AND old.delivery='pending' BEGIN
 DELETE FROM outgoing WHERE bot=new.bot AND id=new.id;
 UPDATE receipts SET delivery='superseded' WHERE bot=new.bot AND id=new.id;
 END;`);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  function transaction(fn) {
    if (db.isTransaction) return fn();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  const events = createEvents(db, transaction, now, retentionDays, readReceipt);
  const poll = pollingState(db, now, transaction);
  const results = createResultQueue({ db, transaction, now, readReceipt });
  const issues = taskIssues({ db, transaction, now, issueProvider, results });
  // Compare all pages from a reconnect to the same pre-start boundary.
  // Advancing the high-water mark must not age out subsequent pages.
  const prior = new Map(
    db
      .prepare('SELECT bot,at FROM checkpoints')
      .all()
      .map(row => [row.bot, row.at])
  );
  const checkpointed = new Set(prior.keys());
  function capture(bot, updates, username, reviewed = false) {
    if (!Number.isSafeInteger(bot)) throw new Error('Missing Telegram receiver identity');
    if (!checkpointed.has(bot)) run('INSERT OR IGNORE INTO history_boundaries VALUES(?,?)', bot, now());
    if (!updates.length) {
      // A quiet first poll also establishes a boundary for the next owner.
      // Never advance it on subsequent empty polls or overwrite a real offset.
      if (!checkpointed.has(bot)) {
        run('INSERT OR IGNORE INTO checkpoints VALUES(?,?,?)', bot, 0, now());
        checkpointed.add(bot);
      }
      return [];
    }
    const accepted = [];
    transaction(() => {
      const checkpoint = prior.get(bot);
      for (const update of updates) {
        if (!Number.isSafeInteger(update.update_id)) throw new Error('Invalid Telegram update ID');
        const m = messageOf(update);
        const prefix = parseTelegramCommandPrefix(m?.text);
        events.capture(bot, update, Boolean(prefix && m.from && !m.from.is_bot && m.chat && !update.edited_message));
        if (update.edited_message && m?.chat) {
          // Even an edit removing the command can arrive first.
          run('INSERT OR REPLACE INTO edits VALUES(?,?,?,?)', bot, m.chat.id, m.message_id, now());
          run("UPDATE receipts SET state='cancelled',reason='edited',body=NULL WHERE bot=? AND chat=? AND msg=? AND state IN ('pending','routing','queued','claimed')", bot, m.chat.id, m.message_id);
        }
        if (!prefix || m.from?.is_bot || !m.chat || !m.from) continue;
        const revision = m.edit_date || 0;
        const edited = db.prepare('SELECT 1 FROM edits WHERE bot=? AND chat=? AND msg=?').get(bot, m.chat.id, m.message_id);
        const ignored = Boolean(edited || update.edited_message || m.forward_origin || m.forward_from || m.forward_date || m.is_automatic_forward || (!reviewed && m.date < startedAt && (!checkpoint || m.date * 1000 < Math.floor(checkpoint / 1000) * 1000 || now() - m.date * 1000 > replayLifetime)));
        const mention = prefix.botMention?.toLowerCase();
        const recipient = mention === username?.toLowerCase() ? '' : mention || '';
        // Receipts reconcile exact resends, including command options, across
        // upgrades. Launch deduplication independently uses target + operation.
        const args = prefix.command === 'fix' ? JSON.stringify(buildFixCommandArgs(m.text).args) : m.text.slice(prefix.length).normalize('NFC').trim();
        const intent = createHash('sha256')
          .update([prefix.command, recipient, args, m.reply_to_message?.message_id || 0].join('\0'))
          .digest('hex');
        const sensitive = prefix.command === 'auth';
        const refuseAuth = buffered && sensitive && (recipient || isForwardedOrReply({ message: m }));
        const rejected = ignored || refuseAuth;
        const envelope = rejected ? null : sensitive ? (buffered ? authEnvelope(update, prefix.botMention) : null) : update;
        const inserted = run(
          `INSERT OR IGNORE INTO receipts(bot,id,chat,topic,sender,msg,revision,received,intent,body,state,reason)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          bot,
          update.update_id,
          m.chat.id,
          m.message_thread_id || 0,
          m.from.id,
          m.message_id,
          revision,
          now(),
          intent,
          envelope && JSON.stringify(envelope),
          rejected ? 'rejected' : 'pending',
          ignored ? 'edited, forwarded or old' : refuseAuth ? 'authentication target or origin' : null
        );
        if (inserted.changes) accepted.push(update.update_id);
        else {
          const original = db.prepare('SELECT sender,intent,body FROM receipts WHERE bot=? AND id=?').get(bot, update.update_id);
          if (original && (original.sender !== m.from.id || original.intent !== intent || (original.body && !sameUpdate(original.body, sensitive ? authEnvelope(update, prefix.botMention) : update)))) throw new Error('Telegram command identity changed');
        }
      }
      if (!reviewed) run('INSERT INTO checkpoints VALUES(?,?,?) ON CONFLICT(bot) DO UPDATE SET high=max(high,excluded.high),at=excluded.at', bot, Math.max(...updates.map(u => u.update_id)), now());
    });
    checkpointed.add(bot);
    return accepted;
  }
  // Only a queued receipt can enter launch. The session is attached before
  // starting the worker. An uncertain launch is never automatically retried.
  function reconcile(bot, tasks) {
    transaction(() => {
      const sessions = new Map(
        Object.values(tasks)
          .filter(task => task.source === 'session' && task.sessionName && task.executionUuid)
          .map(task => [task.sessionName, task.executionUuid])
      );
      for (const row of db.prepare("SELECT id,state,queue,session,body IS NOT NULL AS recoverable FROM receipts WHERE bot=? AND (state IN ('queued','launching') OR (state='ambiguous' AND reason='verify launch before retry'))").all(bot)) {
        if (row.state !== 'queued') {
          if (sessions.has(row.session)) recordLaunch(bot, row.id, row.session, sessions.get(row.session));
          else run("UPDATE receipts SET state='ambiguous',reason='verify launch before retry' WHERE bot=? AND id=?", bot, row.id);
        } else if (!Object.hasOwn(tasks, row.queue) || tasks[row.queue]?.status === 'starting') {
          run("UPDATE receipts SET state=?,reason='missing queue snapshot',next=0 WHERE bot=? AND id=?", row.recoverable ? 'pending' : 'ambiguous', bot, row.id);
        }
      }
    });
  }
  // Keep the prior UUID when a verified retry resets receipts.session. Never
  // copy a command, launch exception or provider response into the trace.
  function recordAttempt(bot, id, state, { sessionId, executionUuid, preparation } = {}) {
    const failure = startupEvidence(preparation);
    run(`INSERT INTO receipt_launches SELECT rowid,?,coalesce(session,?),?,?,?,? FROM receipts WHERE bot=? AND id=? AND state IN ('queued','launching','ambiguous')`, state, sessionId ?? null, taskUuidPattern.test(executionUuid) ? executionUuid : null, failure?.stage ?? null, failure?.code ?? null, now(), bot, id);
  }
  function recordLaunch(bot, id, session, executionUuid) {
    recordAttempt(bot, id, 'launched', { sessionId: session, executionUuid });
    run("UPDATE receipts SET state='launched',reason=NULL,body=NULL,session=? WHERE bot=? AND id=? AND state IN ('queued','launching','ambiguous')", session, bot, id);
  }
  // The Bot API omits routing fields from edit requests. Keep the original
  // reply target for receipt verification, including after a process restart.
  function expectedCard(bot, id, payload) {
    if (!payload.message_id) return payload;
    const card = db.prepare('SELECT chat,topic,msg,business FROM receipts JOIN progress_cards USING(bot,id) LEFT JOIN telegram_routes USING(bot,id) WHERE bot=? AND id=? AND message=?').get(bot, id, payload.message_id);
    return card ? { ...payload, chat_id: card.chat, message_thread_id: card.topic, business_connection_id: card.business, reply_to_message_id: card.msg } : payload;
  }
  function outcome(bot, id) {
    const key = [bot, id];
    const saved = db.prepare('SELECT details FROM retries WHERE bot=? AND id=?').get(bot, id);
    return {
      bot,
      expectedCard: payload => expectedCard(bot, id, payload),
      retry: saved && JSON.parse(saved.details),
      reply: (payload, message, proof) =>
        transaction(() => {
          if (proof) events.accept(bot, id, proof.method, { messages: [proof.message] });
          if (payload) {
            run('DELETE FROM outgoing WHERE bot=? AND id=? AND payload=?', ...key, JSON.stringify(payload));
            if (db.prepare('SELECT 1 FROM outgoing WHERE bot=? AND id=?').get(...key)) return;
          }
          if (message) run('INSERT OR REPLACE INTO notices VALUES(?,?,?)', ...key, message);
          run("UPDATE receipts SET delivery='delivered',state=CASE WHEN state='claimed' THEN 'handled' ELSE state END,reason=CASE WHEN state='claimed' THEN NULL ELSE reason END WHERE bot=? AND id=?", ...key);
        }),
      failedReply: (payload, status = 'failed') =>
        transaction(() => {
          if (status === 'uncertain') return; // keep the private in-flight payload for reconciliation
          if (run('DELETE FROM outgoing WHERE bot=? AND id=? AND payload=?', ...key, JSON.stringify(payload)).changes) run('UPDATE receipts SET delivery=? WHERE bot=? AND id=?', status, ...key);
        }),
      retryReply: (payload, delay) =>
        transaction(() => {
          if (run('UPDATE outgoing SET next=? WHERE bot=? AND id=? AND payload=?', now() + delay, ...key, JSON.stringify(payload)).changes) run("UPDATE receipts SET delivery='pending' WHERE bot=? AND id=?", ...key);
        }),
      sendLater: (method, payload, delay) =>
        transaction(() => {
          // No lease expiry for a send already dispatched. A crash can
          // leave its outcome unknown, never proof of non-delivery.
          run('UPDATE receipts SET delivery=? WHERE bot=? AND id=?', delay === null ? 'uncertain' : 'pending', ...key);
          run('INSERT OR REPLACE INTO outgoing VALUES(?,?,?,?,?,0)', ...key, method, JSON.stringify(payload), delay === null ? (method === 'editMessageText' ? now() + 120000 : inFlight) : now() + delay);
        }),

      finish: (state, result) =>
        transaction(() => {
          if (result) recordAttempt(bot, id, state, result);
          run("UPDATE receipts SET state=?,reason=NULL,body=NULL WHERE bot=? AND id=? AND state NOT IN ('launched','cancelled')", state, bot, id);
        }),
      queue: queue => run("UPDATE receipts SET state='queued',reason=NULL,queue=? WHERE bot=? AND id=? AND state IN ('claimed','handled','queued')", queue, bot, id),
      // /hive starts directly, after its initial card may have been delivered.
      reserveDirect: session => Boolean(run("UPDATE receipts SET state='launching',reason='verifying launch',session=? WHERE bot=? AND id=? AND queue IS NULL AND state IN ('claimed','handled')", session, bot, id).changes),
      reserve: queue => Boolean(run("UPDATE receipts SET state='launching',reason='verifying launch' WHERE bot=? AND id=? AND queue=? AND state='queued'", bot, id, queue).changes),
      identify: session => run("UPDATE receipts SET session=? WHERE bot=? AND id=? AND state='launching'", session, bot, id),
      // Commit the budget before another consumer may reserve this receipt.
      // The instance snapshot can still show "starting" when the process exits.
      backoff: ({ launchHistory, waitingReason, nextAttemptAt }, result) =>
        transaction(() => {
          if (result) recordAttempt(bot, id, 'retry', result);
          if (!run("UPDATE receipts SET state='queued',session=NULL,reason='preparation retry' WHERE bot=? AND id=? AND state='launching'", bot, id).changes) return false;
          run('INSERT OR REPLACE INTO retries VALUES(?,?,?)', bot, id, JSON.stringify({ launchHistory, waitingReason, nextAttemptAt }));
          return true;
        }),
      launch: (session, executionUuid) => transaction(() => recordLaunch(bot, id, session, executionUuid)),
    };
  }
  function restore(bot, queue, task) {
    const row = db.prepare('SELECT id,state,chat,topic,msg,business FROM receipts LEFT JOIN telegram_routes USING(bot,id) WHERE bot=? AND queue=?').get(bot, queue);
    if (!row) return null;
    if (row.state !== 'queued') return false;
    if (task && (task.chatId !== row.chat || (task.businessConnectionId !== undefined && task.businessConnectionId !== row.business) || (task.messageThreadId ?? 0) !== row.topic || (task.replyToMessageId != null && task.replyToMessageId !== row.msg))) throw new Error('Restored Telegram receipt route does not match queue');
    return { ...outcome(bot, row.id), route: { kind: 'message', chat: row.chat, topic: row.topic, msg: row.msg, business: row.business, notice: task?.messageId } };
  }
  function begin(bot, update) {
    const key = [bot, update.update_id];
    const get = () => db.prepare('SELECT * FROM receipts WHERE bot=? AND id=?').get(...key);
    const row = get();
    if (!row) return null;
    if (row.body && !sameUpdate(row.body, update)) throw new Error('Telegram command identity changed');
    if (!run("UPDATE receipts SET state='routing',attempts=attempts+1,next=? WHERE bot=? AND id=? AND attempts=? AND state IN ('pending','routing') AND next<=?", now() + 60000, ...key, row.attempts, now()).changes) return false;
    const finish = (state, reason) => run("UPDATE receipts SET state=?,reason=?,body=NULL WHERE bot=? AND id=? AND state='routing' AND attempts=?", state, reason, ...key, row.attempts + 1);
    let duplicateReason;
    const claim = () =>
      transaction(() => {
        const lease = get();
        if (lease?.state !== 'routing' || lease.attempts !== row.attempts + 1) return false;
        const scope = [bot, row.chat, row.topic, row.sender, row.intent, row.id, row.received, replayLifetime, messageOf(update).business_connection_id ?? null];
        const matches = 'bot=? AND chat=? AND topic=? AND sender=? AND intent=? AND id<>? AND abs(received-?)<=? AND (SELECT business FROM telegram_routes tr WHERE tr.bot=receipts.bot AND tr.id=receipts.id) IS ?';
        const uncertain = db.prepare(`SELECT state FROM receipts WHERE ${matches} AND state IN ('claimed','reading','launching','ambiguous') LIMIT 1`).get(...scope);
        if (uncertain) {
          // The original receipt owns reconciliation. This refused resend
          // must not suppress a later request once the original resolves.
          duplicateReason = uncertain.state;
          finish('duplicate', 'resend during unconfirmed launch');
          return false;
        }
        // The winner updates the pending card, even if a different bot process
        // sent it. Subsequent commands after a successful dispatch are independent.
        const unresolved = `${matches} AND state IN ('pending','routing')`;
        run(`INSERT OR IGNORE INTO notices SELECT bot,?,message FROM receipts JOIN notices USING(bot,id) WHERE ${unresolved} ORDER BY received LIMIT 1`, row.id, ...scope);
        run(`UPDATE receipts SET state='duplicate',reason='resolved by resend',body=NULL WHERE ${unresolved}`, ...scope);
        run("UPDATE receipts SET state='claimed',reason='awaiting handler outcome',next=? WHERE bot=? AND id=?", now() + 120000, ...key);
        return true;
      });
    return {
      ...outcome(...key),
      noReply: () => run("UPDATE receipts SET state='handled',reason='handler declined reply',body=NULL WHERE bot=? AND id=? AND state='claimed' AND attempts=?", ...key, row.attempts + 1),
      queueId: row.queue,
      membership: () => db.prepare("SELECT count(*) pending,min(next) retry FROM receipts WHERE bot=? AND chat=? AND topic=? AND state IN ('pending','routing') AND reason='membership unknown'").get(bot, row.chat, row.topic),
      resumeLookup: row.reason === 'waiting for connectivity' || row.reason === 'resume lookup',
      createIssue: (input, create) => issues.submit(bot, row.id, row.attempts + 1, input, create),
      beginLookup: () => run("UPDATE receipts SET state='reading',reason='lookup',next=? WHERE bot=? AND id=? AND attempts=? AND state='claimed' AND body IS NOT NULL", now() + 120000, ...key, row.attempts + 1).changes,
      progressCard: message =>
        transaction(() => {
          if (!matchesMessage(message, { chat_id: row.chat, message_thread_id: row.topic, reply_to_message_id: row.msg, business_connection_id: messageOf(update).business_connection_id }, false, 'sendMessage', bot)) return;
          if (run("INSERT OR REPLACE INTO progress_cards SELECT bot,id,? FROM receipts WHERE bot=? AND id=? AND attempts=? AND state IN ('claimed','queued','reading')", message.message_id, ...key, row.attempts + 1).changes) run('INSERT OR REPLACE INTO notices VALUES(?,?,?)', ...key, message.message_id);
        }),
      lookupProgress: message => run("INSERT OR REPLACE INTO notices SELECT bot,id,? FROM receipts WHERE bot=? AND id=? AND attempts=? AND state='reading'", message, ...key, row.attempts + 1),
      waitLookup: (after = 0) => run("UPDATE receipts SET state='pending',reason='waiting for connectivity',next=? WHERE bot=? AND id=? AND attempts=? AND state='reading'", now() + Math.max(after, retryDelay(row.attempts)), ...key, row.attempts + 1).changes,
      saveResult: (placeholder, text) => results.save(bot, row.id, row.attempts + 1, placeholder, text),
      replay: row.attempts > 0 || messageOf(update).date < startedAt || row.received < startedAt * 1000,
      claim,
      duplicate: () => duplicateReason,
      reject: reason => finish('rejected', reason),
      defer: (after = 0, pending) =>
        transaction(() => {
          const changed = run("UPDATE receipts SET state='pending',reason='membership unknown',next=? WHERE bot=? AND id=? AND state='routing' AND attempts=?", now() + Math.max(after, retryDelay(row.attempts)), ...key, row.attempts + 1).changes;
          if (changed && pending && !get().delivery) {
            run("UPDATE receipts SET delivery='pending' WHERE bot=? AND id=?", ...key);
            run("INSERT INTO outgoing VALUES(?,?,'sendMessage',?,?,0)", ...key, JSON.stringify(pending), now() + after);
          }
          return changed;
        }),
      notice: () => db.prepare('SELECT message FROM notices WHERE bot=? AND id=?').get(...key)?.message,
      retried: row.attempts > 0,
    };
  }
  function due(bot) {
    // Only interrupted read-only work may regain a claim. A running launch
    // or a computed response can never enter the handler through this path.
    run("UPDATE receipts SET state='pending',reason='resume lookup' WHERE bot=? AND state='reading' AND next<=?", bot, now());
    run("UPDATE receipts SET state='ambiguous',reason='verify handler outcome' WHERE bot=? AND state='claimed' AND next<=?", bot, now());
    run("UPDATE receipts SET state='expired',reason='revalidate manually',body=NULL WHERE bot=? AND state IN ('pending','routing') AND body IS NULL AND max(received,next)<=?", bot, now() - 60000);
    run('DELETE FROM edits WHERE rowid IN (SELECT rowid FROM edits WHERE bot=? AND received<? LIMIT 50)', bot, now() - 2 * 86400000);
    // Only edits have a known destination and can converge after a crash.
    // The in-flight direct send is retained until independent evidence arrives.
    run("UPDATE outgoing SET next=? WHERE bot=? AND next=? AND method='editMessageText' AND id IN (SELECT id FROM receipts WHERE bot=? AND received<?)", now(), bot, inFlight, bot, now() - 120000);
    run("DELETE FROM notices WHERE bot=? AND NOT EXISTS(SELECT 1 FROM receipts r WHERE r.bot=notices.bot AND r.id=notices.id AND r.state IN ('pending','routing','claimed','reading','queued'))", bot);
    run("DELETE FROM receipts WHERE rowid IN (SELECT rowid FROM receipts WHERE bot=? AND received<? AND state IN ('handled','duplicate','rejected','cancelled','launched','failed') AND coalesce(delivery,'') NOT IN ('pending','uncertain','blocked') AND NOT EXISTS(SELECT 1 FROM outgoing o WHERE o.bot=receipts.bot AND o.id=receipts.id) LIMIT 50)", bot, now() - retentionDays * 86400000);
    return db
      .prepare("SELECT body FROM receipts WHERE bot=? AND state IN ('pending','routing') AND next<=? AND body IS NOT NULL ORDER BY received LIMIT 5")
      .all(bot, now())
      .map(row => JSON.parse(row.body));
  }
  let lastProbe = 0;
  async function verifyNotices(bot, signal) {
    const rows = db.prepare('SELECT rowid,* FROM outgoing WHERE bot=? AND next=? AND rowid>? ORDER BY rowid LIMIT 5').all(bot, inFlight, lastProbe);
    lastProbe = rows.length === 5 ? rows.at(-1).rowid : 0;
    await Promise.all(
      rows.map(async row => {
        const deadline = AbortSignal.timeout(5000);
        const attempt = signal ? AbortSignal.any([signal, deadline]) : deadline;
        const messages = await boundedProbe('verify Telegram notice', () => confirmedMessages({ ...noticeEntry(row), signal: attempt }, readReceipt), attempt).catch(() => undefined);
        if (!messages || attempt.aborted) return;
        transaction(() => {
          if (!run('DELETE FROM outgoing WHERE bot=? AND id=? AND payload=? AND next=?', bot, row.id, row.payload, inFlight).changes) return;
          outcome(bot, row.id).reply(null, messages[0], { method: row.method, message: messages[0] });
        });
      })
    );
  }
  async function deliver(bot, send, signal) {
    await issues.reconcile(bot, signal);
    await results.deliver(bot, send, { signal });
    if (readReceipt && !signal?.aborted) await verifyNotices(bot, signal);
    const rows = db.prepare('SELECT * FROM outgoing WHERE bot=? AND next<=? ORDER BY next LIMIT 5').all(bot, now());
    for (const row of rows) {
      if (signal?.aborted) break;
      const claimed = transaction(() => {
        if (!run('UPDATE outgoing SET next=? WHERE bot=? AND id=? AND next=? AND payload=?', row.method === 'editMessageText' ? now() + 120000 : inFlight, bot, row.id, row.next, row.payload).changes) return false;
        run("UPDATE receipts SET delivery='uncertain' WHERE bot=? AND id=?", bot, row.id);
        return true;
      });
      if (!claimed) continue;
      let result;
      try {
        const deadline = AbortSignal.timeout(30000);
        const attempt = signal ? AbortSignal.any([signal, deadline]) : deadline;
        // eslint-disable-next-line no-await-in-loop -- serialize Telegram writes under the shared rate limit
        result = await boundedProbe('deliver notice', () => send(row.method, JSON.parse(row.payload), { signal: attempt }), attempt);
        if (!matchesMessage(result, expectedCard(bot, row.id, JSON.parse(row.payload)), row.method === 'editMessageText', row.method, bot)) throw new Error('Missing Telegram receipt');
      } catch (error) {
        const outcome = deliveryOutcome(error);
        if (outcome !== 'unchanged') {
          if (['uncertain', 'cancelled'].includes(outcome) && row.method !== 'editMessageText') continue;
          if (['refused', 'uneditable'].includes(outcome)) {
            const status = 'failed';
            transaction(() => {
              if (run('DELETE FROM outgoing WHERE bot=? AND id=? AND payload=?', bot, row.id, row.payload).changes) run('UPDATE receipts SET delivery=? WHERE bot=? AND id=?', status, bot, row.id);
            });
            continue;
          }
          const delay = Math.max(retryDelay(row.attempts), 1000 * (error?.response?.parameters?.retry_after || 0));
          transaction(() => {
            if (run('UPDATE outgoing SET next=?,attempts=attempts+1 WHERE bot=? AND id=? AND payload=?', now() + delay, bot, row.id, row.payload).changes) run("UPDATE receipts SET delivery='pending' WHERE bot=? AND id=?", bot, row.id);
          });
          if (outcome === 'throttled') {
            run('UPDATE outgoing SET next=max(next,?) WHERE bot=?', now() + delay, bot);
            break;
          }
          continue;
        }
      }
      transaction(() => {
        if (!run('DELETE FROM outgoing WHERE bot=? AND id=? AND payload=?', bot, row.id, row.payload).changes) return;
        events.accept(bot, row.id, row.method, { messages: [result?.message_id ?? JSON.parse(row.payload).message_id] });
        if (row.method === 'sendMessage' && result?.message_id) run('INSERT OR REPLACE INTO notices VALUES(?,?,?)', bot, row.id, result.message_id);
        run("UPDATE receipts SET delivery='delivered',state=CASE WHEN state='claimed' THEN 'handled' ELSE state END WHERE bot=? AND id=?", bot, row.id);
      });
    }
  }
  return { pendingReview: bot => unverified(db, bot, true), unverified: bot => unverified(db, bot), account: accountOutbox({ db, transaction, now, retentionDays }), transport: botTransport(db), lastPoll: bot => db.prepare('SELECT at FROM polls WHERE bot=? AND disconnected IS NULL').get(bot)?.at ?? null, acknowledgements: acknowledgementStore(db, now, transaction), events, history: historyReader(db, now, capture, transaction), poll, results, capture, begin, due, deliver, restore, reconcile, scan: (bot, dir) => scanIntakeLog(db, bot, dir), health: () => report(db, now()), close: () => db.close() };
}

async function sendWithReceipt(receipt, api, method, payload, args, durable = true) {
  const stage = deliveryContext.getStore()?.stage;
  // Placeholders must never be queued or complete a command receipt.
  if (stage === 'progress') return api(method, payload, ...args);
  if (durable) receipt.sendLater(method, payload, null);
  try {
    const result = await api(method, payload, ...args);
    if (!matchesMessage(result, receipt.expectedCard(payload), method === 'editMessageText', method, receipt.bot)) throw new Error('Missing Telegram receipt');
    receipt.reply(payload, method === 'sendMessage' && result?.message_id, { method, message: result?.message_id ?? payload.message_id });
    return result;
  } catch (error) {
    const after = error?.response?.parameters?.retry_after;
    const outcome = deliveryOutcome(error);
    if (outcome === 'unchanged') receipt.reply(payload);
    // A failed result edit that never left the client is replaced by
    // updateProgress, so the outbox must not also deliver it later.
    else if (durable && ((method === 'editMessageText' && ['uncertain', 'cancelled'].includes(outcome)) || outcome === 'throttled' || (outcome === 'unsent' && !(stage === 'result' && method === 'editMessageText')))) receipt.retryReply(payload, after * 1000 || retryDelay(0));
    else if (durable) receipt.failedReply(payload, ['uncertain', 'cancelled'].includes(outcome) ? 'uncertain' : 'failed');
    throw error;
  }
}

export async function installIntake(bot, { dir, startedAt, allowed, logReceipt, onPoll, now, readHistory, readReceipt, webhookSecret, replyPolicy, retentionDays, adapter, buffered = false }) {
  readHistory ??= trustedArchive(process.env, now);
  const store = await openIntake(dir, { startedAt, now, retentionDays, buffered, readReceipt: readReceipt ?? readHistory?.receipt });
  const capture = updates => {
    const ids = store.capture(bot.botInfo.id, updates, bot.botInfo.username);
    for (const id of ids) {
      try {
        logReceipt?.(bot.botInfo.id, id);
      } catch {
        console.warn('[intake] Receipt diagnostics unavailable');
      }
    }
  };
  bot.telegram.reconcileReceipts = tasks => store.reconcile(bot.botInfo.id, tasks);
  const local = bot.telegram.callApi.bind(bot.telegram);
  const binding = adapter ?? { kind: 'telegraf', protocol: 'bot', bot: local };
  let bound;
  const bind = id => (bound ??= store.transport(id, binding));
  if (bot.botInfo) bind(bot.botInfo.id);
  else if (adapter) throw new Error('Initialize custom bot identity before installing intake');
  const call = (method, ...args) => (bot.botInfo ? bind(bot.botInfo.id) : local)(method, ...args);
  bot.telegram.deliverySummary = () => store.results.summary(bot.botInfo.id);
  bot.telegram.deliverCompletion = (session, info, text, signal) => store.results.completion(bot.botInfo.id, call, session, info, text, signal);
  bot.telegram.restoreReceipt = (queue, task) => {
    const receipt = store.restore(bot.botInfo.id, queue, task);
    if (!receipt || (task?.messageId == null && !task?.replyToMessageId)) return receipt;
    // Restored tasks have no Telegraf update context. Keep their card edit
    // retries isolated from the shared bot client and from every other task.
    const telegram = Object.create(bot.telegram);
    telegram.callApi = (method, payload, ...args) => {
      const matches = method === 'editMessageText' ? task.messageId && payload?.message_id === task.messageId : method === 'sendMessage' && task.replyToMessageId && payload?.reply_to_message_id === task.replyToMessageId;
      if (!matches || !matchesEvent(receipt.route, method, payload)) return store.events.send(bot.botInfo.id, null, call, method, payload, ...args);
      return sendWithReceipt(receipt, call, method, payload, args);
    };
    return { ...receipt, telegram };
  };
  let recover;
  let nextScan = 0;
  bot.telegram.callApi = async (method, ...args) => {
    if (method !== 'getUpdates') return store.events.send(bot.botInfo?.id, null, call, method, ...args);
    return store
      .poll(
        bot.botInfo.id,
        call,
        args,
        batch => {
          try {
            capture(batch);
          } catch (error) {
            console.error('[intake] Poll receipt persistence failed. Offset withheld.', sqliteCode(error) || error.code || error.name);
            throw error;
          }
        },
        reconnected => {
          onPoll?.();
          if (reconnected) nextScan = 0;
          const woken = store.events.wake(bot.botInfo.id);
          if (store.results.wake(bot.botInfo.id) || woken || reconnected) recover?.();
        }
      )
      .catch(error => {
        onPoll?.(null);
        throw error;
      });
  };
  // Telegraf ends the HTTP response even on middleware errors.
  const handle = bot.handleUpdate.bind(bot);
  bot.handleUpdate = async (update, response) => {
    if (response) {
      const provided = response.req?.headers?.['x-telegram-bot-api-secret-token'];
      if (!webhookSecret || typeof provided !== 'string' || Buffer.byteLength(provided) !== Buffer.byteLength(webhookSecret) || !timingSafeEqual(Buffer.from(provided), Buffer.from(webhookSecret))) {
        response.statusCode = 403;
        response.end();
        return;
      }
      try {
        capture([update]);
      } catch (error) {
        console.error('[intake] Webhook receipt persistence failed. Delivery rejected.', sqliteCode(error) || error.code || error.name);
        response.statusCode = 503;
        response.end();
        return;
      }
    }
    return handle(update, response);
  };
  bot.use(async (ctx, next) => {
    const m = messageOf(ctx.update);
    const botId = ctx.botInfo.id;
    bind(botId);
    // Inline webhook replies cannot return evidence of acceptance.
    ctx.telegram.webhookReply = false;
    ctx.requestAcknowledgement = (text, options) => store.acknowledgements.request(ctx, text, options);
    if (ctx.update.edited_message || !parseTelegramCommandPrefix(m?.text) || m.from?.is_bot || !m.from) {
      capture([ctx.update]);
      const native = adapter ? call : ctx.telegram.callApi.bind(ctx.telegram);
      ctx.telegram.callApi = (method, ...args) => store.events.send(botId, ctx.update.update_id, native, method, ...args);
      const acknowledgement = ctx.callbackQuery?.message && ctx.callbackQuery.data?.startsWith('hm:');
      return store.events.handle(botId, ctx.update, ctx, acknowledgement ? () => store.acknowledgements.receive(ctx) : next, replyPolicy);
    }
    let receipt = store.begin(botId, ctx.update);
    if (receipt === null) {
      capture([ctx.update]);
      receipt = store.begin(botId, ctx.update);
    }
    if (!receipt) return;
    if (receipt.replay && !allowed(ctx)) {
      receipt.reject('policy');
      return;
    }
    const api = adapter ? call : ctx.telegram.callApi.bind(ctx.telegram);
    ctx.operationId = 'telegram-' + botId + '-' + ctx.update.update_id;
    ctx.noReply = receipt.noReply;
    let notice = receipt.notice();
    const route = { chat_id: m.chat.id, ...(m.business_connection_id && { business_connection_id: m.business_connection_id }) };
    ctx.intake = {
      ...receipt,
      backgroundRouting: Boolean(recover),
      createIssue: async (input, create) => {
        await receipt.createIssue(input, create);
        await store.results.deliver(botId, api, { id: ctx.update.update_id });
      },
      deliverResult: async (placeholder, text, signal) => {
        if (!(await receipt.saveResult(placeholder, text))) return false;
        return store.results.deliver(botId, api, { id: ctx.update.update_id, signal });
      },
      claim: () => {
        if (!receipt.claim()) return false;
        notice = receipt.notice();
        return true;
      },
      acknowledgeDuplicate: async () => {
        const state = receipt.duplicate();
        if (!state || !allowed(ctx)) return;
        const text = state === 'ambiguous' ? 'Previous command outcome unknown. Check /queue before retrying.' : state === 'launching' && /https?:\/\//i.test(m.text) ? 'This URL is being processed. Check /queue for progress.' : 'This command is already being processed.';
        try {
          await ctx.telegram.callApi('sendMessage', { ...route, message_thread_id: m.message_thread_id, reply_to_message_id: m.message_id, text });
        } catch (error) {
          console.warn('[intake] Duplicate notice unavailable', error.response?.error_code || 'network');
        }
      },
      defer: after => {
        if (!allowed(ctx)) return receipt.reject('policy');
        if (parseTelegramCommandPrefix(m.text)?.command === 'auth') {
          // This command may contain credentials. Its body is never journaled.
          if (!receipt.reject('authentication input withheld').changes) return;
          return sendWithReceipt(receipt, api, 'sendMessage', { ...route, message_thread_id: m.message_thread_id, reply_to_message_id: m.message_id, text: 'Authentication command not dispatched. Membership could not be verified. Authentication input was not saved.' }, []).catch(error => console.warn('[intake] Authentication disposition pending', error.response?.error_code || 'network'));
        }
        const pending = !notice ? { ...route, message_thread_id: m.message_thread_id, reply_to_message_id: m.message_id, text: 'Command pending. Retrying bot membership checks.' } : null;
        const changed = receipt.defer(after, pending);
        if (changed && pending) recover?.();
        return changed;
      },
      reject: async reason => {
        if (!receipt.reject(reason).changes || !notice || !allowed(ctx)) return;
        const payload = { ...route, message_id: notice, text: 'Command not dispatched. Multiple bots are present.' };
        try {
          await sendWithReceipt(receipt, api, 'editMessageText', payload, []);
        } catch (error) {
          console.warn('[intake] Resolution edit unavailable', error.response?.error_code || 'network');
        }
      },
    };
    ctx.telegram.callApi = async (method, payload, ...args) => {
      if (payload?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('hm:')) return store.events.send(botId, ctx.update.update_id, api, method, payload, ...args);
      if (!['sendMessage', 'editMessageText'].includes(method) || payload?.chat_id !== m.chat.id) return store.events.send(botId, ctx.update.update_id, api, method, payload, ...args);
      const original = { kind: 'message', chat: m.chat.id, topic: m.message_thread_id ?? 0, msg: m.message_id, business: m.business_connection_id ?? null, notice: receipt.notice() };
      if (!matchesEvent(original, method, payload)) return store.events.send(botId, ctx.update.update_id, api, method, payload, ...args);
      if (notice && method === 'sendMessage' && (payload.message_thread_id || 0) === (m.message_thread_id || 0)) {
        payload = { ...payload, message_id: notice };
        delete payload.message_thread_id;
        delete payload.reply_to_message_id;
        delete payload.reply_parameters;
        method = 'editMessageText';
        notice = null;
      }
      // The replaceable notice slot is for a single status card. Ordinary
      // replies share the ordered event outbox with attachments and buttons.
      const sensitive = parseTelegramCommandPrefix(m.text)?.command === 'auth';
      if (!sensitive && !deliveryContext.getStore()?.stage) return store.events.send(botId, ctx.update.update_id, api, method, payload, ...args);
      return sendWithReceipt(receipt, api, method, payload, args, !sensitive);
    };
    return next();
  });
  return signal => {
    let running = false;
    let wakePending = false;
    let previousPoll;

    const tick = async () => {
      if (running || signal.aborted || !bot.botInfo) return;
      running = true;
      try {
        bind(bot.botInfo.id);
        if (buffered) {
          const at = store.lastPoll(bot.botInfo.id);
          if (at !== previousPoll) {
            previousPoll = at;
            onPoll?.(at);
            if (at != null) {
              store.events.wake(bot.botInfo.id);
              store.results.wake(bot.botInfo.id);
            }
          }
        }
        for (const update of [...store.events.due(bot.botInfo.id), ...store.due(bot.botInfo.id)]) {
          if (signal.aborted) break;
          // eslint-disable-next-line no-await-in-loop -- preserve command order within each replay batch
          await bot.handleUpdate(update).catch(() => console.warn('[intake] Handler interrupted. Check pending receipts.'));
        }
        await store.deliver(bot.botInfo.id, call, signal);
        await store.events.recover(bot.botInfo.id, call, signal);
        await store.acknowledgements.remind(bot.botInfo.id, bot.telegram.callApi.bind(bot.telegram), signal);
        if (Date.now() >= nextScan) {
          nextScan = Date.now() + 30000;
          if (readHistory) await store.history(bot.botInfo.id, bot.botInfo.username, readHistory, allowed, signal).catch(error => console.warn('[intake] History unavailable', error.name));
          await store.scan(bot.botInfo.id).catch(error => console.warn('[intake] Receipt log unavailable', error.code || error.name));
          const health = store.health();
          if (health.polls.some(row => row.ageMs > 120000)) console.warn('[intake] No successful Telegram poll for over two minutes');
          if (health.events?.inbound.some(row => ['pending', 'processing', 'missing'].includes(row.state) && Date.now() - row.oldest > 300000)) console.warn('[intake] Aging event receipts', health.events.pending);
          if (health.oldestMs > 300000 || health.gaps.length || health.uncertain) console.warn('[intake] Aging or unaccounted updates', health.pending, health.gaps.length, health.uncertain);
        }
      } catch (error) {
        console.error('[intake] Reconciliation failed', sqliteCode(error) || error.code || error.name);
      } finally {
        running = false;
        if (wakePending) {
          wakePending = false;
          void tick();
        }
      }
    };
    // A healthy poll can land after deliver() took its snapshot but
    // before the scan finishes. Coalesce signals without losing the wake.
    recover = () => {
      if (running) wakePending = true;
      else void tick();
    };
    void tick();
    const timer = setInterval(tick, 5000);
    if (!buffered) timer.unref();
    signal.addEventListener(
      'abort',
      () => {
        clearInterval(timer);
        if (bot.botInfo) store.poll.release(bot.botInfo.id);
      },
      { once: true }
    );
  };
}
