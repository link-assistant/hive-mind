// Use the caller's private SQLite database. enqueue and onChange participate
// in its transactions, so command completion and the delivery obligation
// cannot be committed separately. Nothing from intent or receipt is logged.
import { diagnoseFailure } from '../runtime/errors/diagnosis.mjs';
import { retryFloor } from './retry.mjs';
import { boundedProbe } from '../runtime/probe-deadline.mjs';
import { backoff, networkFailure, withNetworkSlot } from './policy.mjs';

const encode = value => JSON.stringify(value ?? null);
const lostLease = Symbol('lost lease');
const terminal = new Set(['confirmed', 'cancelled', 'blocked']);

export function createOperations({ db, transaction, now = Date.now, random = Math.random, onChange = () => {}, attemptMs = 30000 }) {
  db.exec(`CREATE TABLE IF NOT EXISTS network_operations(
 service TEXT,owner TEXT,operation TEXT,part INTEGER,intent TEXT,checkpoint TEXT,receipt TEXT,
 status TEXT,reason TEXT,attempts INTEGER DEFAULT 0,ready INTEGER DEFAULT 0,
 floor INTEGER DEFAULT 0,lease INTEGER DEFAULT 0,generation INTEGER DEFAULT 0,
 PRIMARY KEY(service,owner,operation,part));
 CREATE TABLE IF NOT EXISTS network_failures(
 service TEXT,owner TEXT,operation TEXT,part INTEGER,original TEXT,latest TEXT,
 PRIMARY KEY(service,owner,operation,part));
 CREATE TABLE IF NOT EXISTS network_outcomes(
 service TEXT,owner TEXT,operation TEXT,part INTEGER,summary TEXT,
 PRIMARY KEY(service,owner,operation,part));
 CREATE TRIGGER IF NOT EXISTS forget_network_outcomes AFTER DELETE ON network_operations BEGIN
 DELETE FROM network_outcomes WHERE service=old.service AND owner=old.owner AND operation=old.operation AND part=old.part;
 END;
 CREATE TRIGGER IF NOT EXISTS forget_network_failures AFTER DELETE ON network_operations BEGIN
 DELETE FROM network_failures WHERE service=old.service AND owner=old.owner AND operation=old.operation AND part=old.part;
 END;
 CREATE INDEX IF NOT EXISTS network_due ON network_operations(service,owner,ready,lease);`);
  const key = row => [row.service, String(row.owner), String(row.operation), row.part];
  const where = 'service=? AND owner=? AND operation=? AND part=?';
  const get = row => db.prepare('SELECT * FROM network_operations WHERE ' + where).get(...key(row));
  // Keep one bounded summary per operation. Never store a payload, receipt
  // or adapter error text here. Existing rows predate these observations.
  function outcome(row) {
    const record = db.prepare('SELECT summary FROM network_outcomes WHERE ' + where).get(...key(row));
    if (record) return JSON.parse(record.summary);
  }
  function recordOutcome(row, detail) {
    const summary = encode({ provider: row.service, ...detail });
    db.prepare('INSERT INTO network_outcomes VALUES(?,?,?,?,?) ON CONFLICT(service,owner,operation,part) DO UPDATE SET summary=excluded.summary').run(...key(row), summary);
  }
  // Only the private database reader can access excerpts. Do not include
  // them in health reports, public notifications, trace logs or replay data.
  function failures(row) {
    const evidence = db.prepare('SELECT original,latest FROM network_failures WHERE ' + where).get(...key(row));
    if (evidence) return { original: JSON.parse(evidence.original), latest: JSON.parse(evidence.latest) };
  }
  function enqueue(row) {
    const body = encode(row.intent);
    const inserted = db.prepare("INSERT OR IGNORE INTO network_operations(service,owner,operation,part,intent,status) VALUES(?,?,?,?,?,'ready')").run(...key(row), body);
    if (!inserted.changes && get(row).intent !== body) throw new Error('Network operation identity conflict');
  }
  const ordered = `NOT EXISTS(SELECT 1 FROM network_operations p WHERE p.service=n.service AND p.owner=n.owner AND p.operation=n.operation AND p.part<n.part AND p.status!='confirmed')`;
  function due(service, owner, operation) {
    return db.prepare(`SELECT service,owner,operation,part FROM network_operations n WHERE service=? AND owner=? AND (? IS NULL OR operation=?) AND ready<=? AND lease<=? AND status IN ('ready','verify') AND ${ordered} ORDER BY ready,rowid LIMIT 8`).all(service, String(owner), operation ?? null, operation == null ? null : String(operation), now(), now());
  }
  function wake(service, owner) {
    // A healthy poll is a hint, not proof of delivery. Never shorten a
    // provider's Retry-After or wake an operation that needs human evidence.
    return db.prepare("UPDATE network_operations SET ready=max(?,floor) WHERE service=? AND owner=? AND ready>? AND status IN ('ready','verify') AND reason='offline'").run(now(), service, String(owner), now()).changes;
  }
  function cancel(row) {
    return transaction(() => {
      const changed = db.prepare("UPDATE network_operations SET status='cancelled',reason='operator',generation=generation+1 WHERE " + where + " AND status IN ('ready','verify') AND lease<=?").run(...key(row), now()).changes;
      if (changed) {
        const current = get(row);
        const prior = outcome(row);
        recordOutcome(row, { phase: 'cancel', cause: 'operator', status: 'cancelled', effect: prior?.effect ?? 'unknown', attempt: prior?.attempt ?? current.attempts, deadline: prior?.deadline ?? null, cancellation: 'operator', retryable: false, next: 'none' });
        onChange(current);
      }
      return Boolean(changed);
    });
  }
  async function run(row, adapter, parent) {
    if (parent?.aborted) return;
    // Persist the unknown outcome before the side effect. If the worker dies
    // after remote success, the next owner must verify before doing anything.
    const claim = transaction(() => {
      const prior = get(row);
      if (!prior || terminal.has(prior.status)) return;
      const expires = now() + attemptMs;
      const acquired = db.prepare("UPDATE network_operations AS n SET generation=generation+1,lease=?,status='verify' WHERE " + where + ' AND ready<=? AND lease<=? AND ' + ordered).run(expires + 5000, ...key(row), now(), now());
      if (!acquired.changes) return;
      const observation = { attempt: prior.attempts + 1, generation: prior.generation + 1, deadline: expires };
      recordOutcome(row, { ...observation, phase: 'claim', status: 'verify', cause: null, cancellation: null, effect: 'unknown', retryable: false, next: 'verify' });
      return { ...prior, generation: observation.generation, observation };
    });
    if (!claim) return;
    const deadline = AbortSignal.timeout(attemptMs);
    const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
    const entry = { ...row, attempt: claim.attempts + 1, intent: JSON.parse(claim.intent), checkpoint: JSON.parse(claim.checkpoint), signal };
    let verifying = claim.status === 'verify';
    let dispatched = false;
    let verdict;
    let fault;
    let evidence;
    try {
      const request = () =>
        withNetworkSlot(row.service, signal, async () => {
          const prior = verifying ? await boundedProbe('verify effect', () => adapter.verify(entry), signal) : { status: 'absent' };
          // A failed probe or an indeterminate read can never authorize a write.
          if (!['absent', 'replayable'].includes(prior?.status)) return prior;
          signal.throwIfAborted();
          // A slot or an absence check can outlive this owner. Fence the
          // actual write, including replay after another replica took over.
          const at = now();
          const renewed = db.prepare('UPDATE network_operations SET lease=? WHERE ' + where + " AND generation=? AND lease>? AND status='verify'").run(at + attemptMs + 5000, ...key(row), claim.generation, at);
          if (!renewed.changes) return lostLease;
          verifying = false;
          dispatched = true;
          const reply = await boundedProbe('apply effect', () => adapter.apply(entry), signal);
          verifying = true;
          return boundedProbe('verify receipt', () => adapter.verify(entry, reply), signal);
        });
      // Admit paced destinations before taking a shared service slot. Waiting
      // on one chat must leave capacity for other chats and control messages.
      const destination = adapter.destination?.(entry);
      verdict = destination == null ? await request() : await withNetworkSlot(JSON.stringify([row.service, String(row.owner), String(destination)]), signal, request, 2);
    } catch (error) {
      fault = networkFailure(error, { write: !verifying, stage: verifying ? 'verify' : 'apply' });
      evidence = encode({ ...fault, ...diagnoseFailure('Network ' + fault.stage, error, { attempt: entry.attempt, at: new Date(now()).toISOString() }) });
      const retryAfter = retryFloor(error, now());
      if (!verifying && fault.certainty === 'refused' && !fault.transient) verdict = { status: 'blocked', code: fault.code };
      // Permission to check a receipt can be denied after a successful
      // write. Stop automatic retries without asserting the write failed.
      else if (['certificate', 'authentication', 'permission', 'proxy-authentication'].includes(fault.code)) verdict = { status: 'blocked', code: fault.code };
      else verdict = { status: !verifying && (!dispatched || fault.retry) ? 'absent' : 'unknown', offline: true, retryAfter };
    }
    if (verdict === lostLease) return;
    const state = transaction(() => {
      const current = get(row);
      if (!current || current.generation !== claim.generation) return;
      if (evidence) {
        db.prepare('INSERT INTO network_failures VALUES(?,?,?,?,?,?) ON CONFLICT(service,owner,operation,part) DO UPDATE SET latest=excluded.latest').run(...key(row), evidence, evidence);
      }
      const confirmed = verdict?.status === 'confirmed' && verdict.receipt != null;
      const partial = verdict?.status === 'partial' && verdict.checkpoint != null;
      const status = confirmed ? 'confirmed' : verdict?.status === 'blocked' ? 'blocked' : partial || verdict?.status === 'absent' ? 'ready' : 'verify';
      const floor = now() + Math.max(0, Number(verdict?.retryAfter) || 0);
      const ready = terminal.has(status) ? 0 : Math.max(floor, now() + (partial ? 0 : backoff(claim.attempts + 1, { base: 3000, random })));
      const reason = confirmed ? null : verdict?.offline ? 'offline' : status === 'verify' ? 'reconcile' : status === 'blocked' ? (verdict.code ?? 'refused') : partial ? 'partial' : 'absent';
      db.prepare('UPDATE network_operations SET status=?,reason=?,lease=0,attempts=attempts+1,ready=?,floor=?,checkpoint=?,receipt=? WHERE ' + where).run(status, reason, ready, floor, partial ? encode(verdict.checkpoint) : claim.checkpoint, confirmed ? encode(verdict.receipt) : null, ...key(row));
      const phase = verifying ? (dispatched ? 'receipt' : 'verify') : dispatched ? 'apply' : 'admission';
      const effect = confirmed ? 'confirmed' : partial ? 'partial' : verifying && fault ? 'unknown' : !verifying && !dispatched ? 'unsent' : (fault?.certainty ?? (verdict?.status === 'absent' ? 'absent' : 'unknown'));
      const next = { ready: partial ? 'continue' : 'apply', blocked: 'inspect', verify: 'verify', confirmed: 'none' }[status];
      const cancellation = deadline.aborted && signal.reason === deadline.reason ? 'deadline' : parent?.aborted ? 'parent' : null;
      const cause = fault?.code ?? (confirmed ? null : status === 'blocked' ? 'adapter-refusal' : reason);
      recordOutcome(row, { ...claim.observation, phase, effect, next, cause, cancellation, retryable: status === 'ready', status });
      const result = get(row);
      onChange(result);
      return status;
    });
    if (state && process.env.HIVE_MIND_NETWORK_DEBUG === '1' && (claim.reason !== get(row)?.reason || claim.status !== state)) {
      const event = { service: row.service, stage: fault?.stage || 'receipt', code: fault?.code, certainty: fault?.certainty, attempt: claim.attempts + 1, status: state, at: new Date(now()).toISOString() };
      console.info('[network]', JSON.stringify(event));
    }
    return state;
  }
  return { enqueue, get, due, wake, cancel, run, failures, outcome };
}
