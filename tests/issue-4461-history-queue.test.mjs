/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { withCodexStorage } from '../src/codex-state/storage-lock.mjs';
import { withSharedAuthRefreshLock } from '../src/lib/auth/shared-auth-refresh-lock.mjs';
import { prepareTaskDatabases, mergeTaskDatabases } from '../src/codex-state/forks.mjs';
import { preparationFailure } from '../src/lib/docker/isolation/start-gate.mjs';
import { startupEvidence, startupFromJournal, launchSignature } from '../src/lib/cli/tasks/launch-failure.mjs';
import { recordPreparation, launchRetryReason } from '../src/lib/queue/launch-retry.mjs';

async function store(t) {
  const sqlite = await mkdtemp(join(tmpdir(), 'history-queue-'));
  t.after(() => Promise.all([sqlite, sqlite + '-forks'].map(dir => rm(dir, { recursive: true, force: true }))));
  const directory = join(sqlite, '.maintenance');
  await mkdir(directory, { mode: 0o700 });
  return { sqlite, directory };
}
test('only the private history lock admits the longer queue budget', async t => {
  const { directory, sqlite } = await store(t);
  for (const [dir, lockName] of [
    [directory, 'auth.lock'],
    [sqlite, 'history.lock'],
  ]) {
    await assert.rejects(withSharedAuthRefreshLock({ directory: dir, lockName, waitMs: 300001 }, () => true));
  }
  assert.equal(await withCodexStorage(sqlite, () => 42, { waitMs: 1800000 }), 42);
  await assert.rejects(withCodexStorage(sqlite, () => true, { waitMs: 1800001 }));
});

test('a timed out waiter reports contention to the manager and existing status, cancellation forbids retry', { timeout: 10000 }, async t => {
  const { sqlite, directory } = await store(t);
  await withCodexStorage(sqlite, async () => {
    let count = 0;
    const call = async signal => withCodexStorage(sqlite, () => count++, { waitMs: 60, signal });
    const error = await call().catch(e => e);
    const failure = preparationFailure('sqlite-fork', error, true);
    const report = startupEvidence(failure);
    assert.equal(report.code, 'ETIMEDOUT');
    assert.equal(report.lock, 'history.lock');
    assert.equal(report.category, 'contention');
    assert.ok(report.queueMs > 0 && report.elapsedMs >= report.queueMs);
    assert.equal(launchSignature({ status: 'launch-failed', startup: report }), 'storage-preparation');
    assert.equal(startupEvidence({ ...report, queueMs: 'secret' }).lock, undefined);
    const journal = startupFromJournal({ reason: 'Codex SQLite history.lock contention queueMs=500 elapsedMs=501. Stage sqlite-fork (ETIMEDOUT), cleanup verified, retryable true.' });
    assert.equal(journal.queueMs, 500);
    const item = { nextAttemptAt: Date.now() + 30000 };
    assert.equal(recordPreparation(item, failure).retry, true);
    assert.match(launchRetryReason(item), /history\.lock.*contention.*queueMs=\d+.*elapsedMs=\d+/);
    const controller = new AbortController();
    const pending = call(controller.signal).catch(e => e);
    controller.abort();
    const cancelled = preparationFailure('sqlite-fork', await pending, true);
    assert.equal(cancelled.retryable, false);
    assert.equal(cancelled.category, 'cancelled');
    assert.equal(count, 0);
  });
  await chmod(join(directory, 'history.lock'), 0o644);
  await assert.rejects(
    withCodexStorage(sqlite, () => true),
    e => e.category === 'unsafe' && !e.message.includes(sqlite)
  );
});

test('merge, cancelled waiter, launch and cleanup queue across processes and survive a dead predecessor', { timeout: 15000 }, async t => {
  const { sqlite, directory } = await store(t);
  const source = join(sqlite, 'queue.mjs');
  await writeFile(
    source,
    `import {withCodexStorage} from '${new URL('../src/codex-state/storage-lock.mjs', import.meta.url)}';
 await withCodexStorage(process.argv[2],async()=>{process.send('entered');await new Promise(resolve=>process.once('message',resolve))},{waitMs:5000});
 process.disconnect();`
  );
  const processes = [];
  const launch = async () => {
    const worker = fork(source, [sqlite], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exit = once(worker, 'exit');
    processes.push({ worker, exit });
    const entry = once(worker, 'message');
    for (let i = 0; i < 100; i++) {
      if ((await readdir(directory)).filter(name => name.startsWith('ticket-')).length === processes.length) return { worker, entry, exit };
      await delay(10);
    }
    assert.fail('no admission ticket');
  };
  t.after(async () => {
    for (const { worker, exit } of processes) {
      if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
      await exit;
    }
  });
  const holder = await launch();
  await holder.entry;
  const cancelled = await launch();
  const prepare = await launch();
  const cleanup = await launch();
  cancelled.worker.kill('SIGKILL');
  await cancelled.exit;
  holder.worker.send('release');
  await holder.exit;
  await prepare.entry;
  const result = await Promise.race([cleanup.entry.then(() => true), delay(50, false)]);
  assert.equal(result, false);
  prepare.worker.send('release');
  await prepare.exit;
  await cleanup.entry;
  cleanup.worker.send('release');
  await cleanup.exit;
  assert.deepEqual(
    (await readdir(directory)).filter(name => name.startsWith('ticket-')),
    []
  );
});

test('retained and cleanup requests share a completed generation, but a resumed writer is merged again', { timeout: 15000 }, async t => {
  const { sqlite } = await store(t);
  const logs = [];
  const timings = [];
  const opts = { sqlite, sessionId: 'sample', retain: true, verbose: true, warn: s => logs.push(s), onTiming: event => timings.push(event) };
  const work = await prepareTaskDatabases(opts);
  const filename = 'notes_1.sqlite';
  function write(sql) {
    const db = new DatabaseSync(join(work, filename));
    db.exec(sql);
    db.close();
  }
  write("CREATE TABLE notes(id INTEGER PRIMARY KEY, text TEXT); INSERT INTO notes VALUES(1,'first')");
  assert.deepEqual(await Promise.all([mergeTaskDatabases(opts), mergeTaskDatabases(opts)]), [true, true]);
  assert.equal(logs.filter(s => s.includes('merge durationMs=')).length, 1);
  write("INSERT INTO notes VALUES(2,'second')");
  await mergeTaskDatabases(opts);
  await mergeTaskDatabases({ ...opts, retain: false });
  assert.equal(logs.filter(s => s.includes('merge durationMs=')).length, 2);
  assert.deepEqual(
    timings.map(item => item.outcome),
    ['merged', 'unchanged', 'merged', 'unchanged']
  );
  for (const event of timings) {
    assert.ok(event.queueMs >= 0 && event.holdMs >= 0 && event.elapsedMs >= event.queueMs);
    assert.equal(event.sessionId, 'sample');
  }
  const db = new DatabaseSync(join(sqlite, filename));
  t.after(() => db.close());
  assert.deepEqual(
    db
      .prepare('SELECT text FROM notes ORDER BY id')
      .all()
      .map(r => r.text),
    ['first', 'second']
  );
});

test('a deferred cleanup cannot discard changes made after the retained merge', async t => {
  const { sqlite } = await store(t);
  const options = { sqlite, sessionId: 'resume' };
  const work = await prepareTaskDatabases(options);
  const file = 'items_1.sqlite';
  const db = new DatabaseSync(join(work, file));
  db.exec('CREATE TABLE notes(id TEXT PRIMARY KEY); INSERT INTO notes VALUES (1)');
  db.close();
  let remove;
  await mergeTaskDatabases({
    ...options,
    deferCleanup: operation => {
      remove = operation;
    },
  });
  const resumed = new DatabaseSync(join(work, file));
  resumed.exec('INSERT INTO notes VALUES (2)');
  resumed.close();
  await remove();
  const host = new DatabaseSync(join(sqlite, file));
  t.after(() => host.close());
  assert.equal(host.prepare('SELECT COUNT(*) n FROM notes').get().n, 2);
});

for (const scenario of ['concurrent edit', 'equal timestamp', 'removed canonical row', 'independent insertion']) {
  test('retained work with ambiguous ' + scenario + ' cannot replace later history', async t => {
    const { sqlite } = await store(t);
    const options = { sqlite, sessionId: 'retained' };
    const file = 'items_1.sqlite';
    const host = new DatabaseSync(join(sqlite, file));
    t.after(() => host.close());
    const time = scenario === 'equal timestamp' ? ',updated_at INTEGER DEFAULT 1' : '';
    host.exec('CREATE TABLE notes(id TEXT PRIMARY KEY,content TEXT' + time + "); INSERT INTO notes(id,content) VALUES ('k','base')");
    const inserted = scenario === 'independent insertion';
    if (inserted) host.exec('DELETE FROM notes');
    const work = await prepareTaskDatabases(options);
    if (inserted) host.exec("INSERT INTO notes VALUES ('k','newer')");
    const task = new DatabaseSync(join(work, file));
    task.exec(inserted ? "INSERT INTO notes VALUES ('k','fork')" : "UPDATE notes SET content='fork'");
    task.close();
    const deleted = scenario === 'removed canonical row';
    host.exec(deleted ? 'DELETE FROM notes' : "UPDATE notes SET content='newer'");
    await assert.rejects(mergeTaskDatabases(options), { code: 'SQLITE_HISTORY_CONFLICT' });
    assert.equal(host.prepare('SELECT content FROM notes').get()?.content, deleted ? undefined : 'newer');
    assert.ok((await readdir(work)).includes(file));
  });
}

test('concurrent turn metadata, launch snapshot and repeated cleanup preserve mapped payloads and polling', { timeout: 30000 }, async t => {
  const { verifyHistoryLoad } = await import('../experiments/issue-4461/history-load.mjs');
  t.diagnostic(JSON.stringify(await verifyHistoryLoad()));
});

test('history lock distinguishes a failed operation from admission and ignores telemetry failures', async t => {
  const { sqlite } = await store(t);
  const seen = [];
  const onTiming = item => {
    seen.push(item);
    throw new Error('sink failure');
  };
  await assert.rejects(
    withCodexStorage(
      sqlite,
      async () => {
        throw new Error('merge failed');
      },
      { onTiming }
    ),
    /merge failed/
  );
  assert.equal(seen[0].outcome, 'failed');
  assert.ok(seen[0].holdMs >= 0);
  assert.equal(await withCodexStorage(sqlite, () => 42, { onTiming }), 42);
  assert.equal(seen[1].outcome, 'completed');
});
