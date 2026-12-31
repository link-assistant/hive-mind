/** @hive-mind-test-suite default,pr-essential */
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { prepareTaskDatabases, mergeTaskDatabases } from '../src/codex-state/forks.mjs';
import { describeSchema } from '../src/codex-state/schema.mjs';
import { mapLocalIds } from '../src/codex-state/local-ids.mjs';
import { runMaintenance } from '../src/codex-state/maintenance/run.mjs';

const schema = `CREATE TABLE turns(id INTEGER PRIMARY KEY, label TEXT);
CREATE TABLE facts(turn INTEGER REFERENCES turns(id), ordinal INTEGER, fact_index INTEGER, payload BLOB, PRIMARY KEY(turn,ordinal,fact_index));`;

for (const collision of [true, false])
  test(`mapped foreign keys support composite index lookup (collision=${collision})`, t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    for (const name of ['identity', 'original', 'incoming']) db.exec(`ATTACH ':memory:' AS ${name}`);
    for (const name of ['main', 'original', 'incoming']) db.exec(schema.replaceAll('CREATE TABLE ', `CREATE TABLE ${name}.`));
    db.exec(`INSERT INTO main.turns VALUES(9007199254740992,'host');
  INSERT INTO incoming.turns VALUES(${collision ? '9007199254740992' : '9007199254740993'},'task');
  INSERT INTO incoming.facts SELECT id,0,1,NULL FROM incoming.turns;
  INSERT INTO incoming.facts VALUES(NULL,1,1,NULL)`);
    const names = ['turns', 'facts'];
    const shapes = describeSchema(db, names);
    let n = 0;
    mapLocalIds(db, names, shapes, true, () => String(++n));
    const { source, original } = shapes.facts;
    assert.equal(db.prepare(`SELECT count(*) n FROM ${source} WHERE turn IS NULL OR turn=9007199254740993`).get().n, 2);
    for (const table of [source, original]) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN DELETE FROM facts AS h WHERE EXISTS(SELECT 1 FROM ${table} b WHERE h.turn IS b.turn AND h.ordinal IS b.ordinal AND h.fact_index IS b.fact_index AND h.payload IS b.payload)`).all();
      assert.match(plan.map(row => row.detail).join(' '), /SEARCH b USING .*INDEX .*turn=.*ordinal=.*fact_index=/);
    }
  });

for (const [parents, collision] of [
  [250, true],
  [1050, false],
  [1050, true],
])
  test(`turn metadata merge and resume leave timers responsive (parents=${parents}, collision=${collision})`, { timeout: 30000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'metadata-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const sqlite = path.join(root, 'store');
    await fs.mkdir(sqlite);
    const file = 'turn_metadata_1.sqlite';
    const db = new DatabaseSync(path.join(sqlite, file));
    t.after(() => db.close());
    db.exec(
      schema +
        `WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<${parents})
  INSERT INTO turns SELECT n,'base' FROM ids;
  INSERT INTO facts SELECT a.id,0,b.id,zeroblob(80) FROM turns a JOIN turns b ON b.id<=67`
    );
    const options = { sqlite, sessionId: 'test', env: {} };
    const work = await prepareTaskDatabases(options);
    db.exec(`INSERT INTO turns VALUES(${collision ? 2000 : 2001},'host')`);
    const task = new DatabaseSync(path.join(work, file));
    task.exec("INSERT INTO turns VALUES(2000,'task'); UPDATE facts SET payload=NULL WHERE turn=1");
    task.close();
    const messages = [];
    let ticks = 0,
      maxGap = 0;
    const started = performance.now();
    let last = started;
    const sample = () => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
      ticks++;
    };
    const timer = setInterval(sample, 10);
    try {
      await mergeTaskDatabases({ ...options, retain: true, verbose: true, warn: line => messages.push(line) });
      sample();
      t.diagnostic('mergeMs=' + Math.round(last - started) + ' maxGapMs=' + Math.round(maxGap));
      assert.ok(maxGap < 1000);
      assert.ok(messages.some(line => /query=DELETE durationMs=/.test(line)));
      assert.ok(messages.every(line => !line.includes('payload') && !line.includes('label')));
      assert.ok(ticks >= 2);
    } finally {
      clearInterval(timer);
    }
    const resumed = new DatabaseSync(path.join(work, file));
    resumed.exec("UPDATE turns SET label='resumed' WHERE id=2000");
    resumed.close();
    await mergeTaskDatabases(options);
    assert.equal(db.prepare("SELECT count(*) n FROM turns WHERE label='resumed'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM turns WHERE label='host'").get().n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM facts').get().n, parents * 67);
    assert.equal(db.prepare('SELECT count(*) n FROM turns').get().n, parents + 2);
    assert.equal(db.prepare('SELECT count(*) n FROM facts WHERE payload IS NULL').get().n, 67);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  });

test('a lost worker receipt or crash cannot authorize fork deletion', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'worker-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const worker = path.join(root, 'failed.mjs');
  const lock = await fs.open(path.join(root, 'lock'), 'w');
  t.after(() => lock.close());
  for (const action of ['process.disconnect()', 'process.send({done:true}); process.exitCode=1;process.disconnect()']) {
    await fs.writeFile(worker, `process.once('message',()=>{${action}})`);
    await assert.rejects(
      runMaintenance({ operation: 'merge' }, lock.fd, () => {}, { worker }),
      { code: 'SQLITE_WORKER_FAILED' }
    );
  }
});

import { mergeDatabase } from '../src/codex-state/merge.mjs';
import { forkPaths } from '../src/codex-state/forks.mjs';

test('recovery publishes a committed baseline before processing subsequent edits', { timeout: 15000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'checkpoint-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sqlite = path.join(root, 'store');
  const name = 'state_5.sqlite';
  await fs.mkdir(sqlite);
  const db = new DatabaseSync(path.join(sqlite, name));
  t.after(() => db.close());
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items(id INTEGER PRIMARY KEY AUTOINCREMENT,value TEXT); INSERT INTO items VALUES(1,'first')");
  const options = { sqlite, sessionId: 'stopped' };
  const work = await prepareTaskDatabases(options);
  const { baseline } = forkPaths(sqlite, options.sessionId);
  const task = new DatabaseSync(path.join(work, name));
  task.exec("UPDATE items SET value='task' WHERE id=1; INSERT INTO items VALUES(2,'second')");
  task.close();
  db.exec("INSERT INTO items VALUES(2,'different')");
  const staging = await fs.mkdtemp(path.join(root, 'merge-'));
  await assert.rejects(
    mergeDatabase({
      name,
      sqlite,
      work,
      baseline,
      staging,
      afterCommit() {
        throw new Error('lost receipt');
      },
    }),
    /lost receipt/
  );
  await fs.rm(staging, { recursive: true });
  db.exec("UPDATE items SET value='newer' WHERE id=1");
  await mergeTaskDatabases(options);
  assert.deepEqual(
    db
      .prepare('SELECT value FROM items ORDER BY id')
      .all()
      .map(row => row.value),
    ['newer', 'different', 'second']
  );
});

test('new database publication recognizes the winning inode across a lost acknowledgement', { timeout: 15000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'publication-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sqlite = path.join(root, 'store');
  const name = 'state_5.sqlite';
  const options = { sqlite, sessionId: 'first' };
  const work = await prepareTaskDatabases(options);
  const { baseline } = forkPaths(sqlite, options.sessionId);
  const db = new DatabaseSync(path.join(work, name));
  db.exec("CREATE TABLE items(id INTEGER PRIMARY KEY AUTOINCREMENT,value TEXT); INSERT INTO items VALUES(1,'original')");
  db.close();
  const staging = await fs.mkdtemp(path.join(root, 'merge-'));
  await assert.rejects(
    mergeDatabase({
      name,
      sqlite,
      work,
      baseline,
      staging,
      afterCommit() {
        throw new Error('interrupted');
      },
    }),
    /interrupted/
  );
  const host = new DatabaseSync(path.join(sqlite, name));
  t.after(() => host.close());
  host.exec("UPDATE items SET value='newer'");
  await mergeTaskDatabases(options);
  assert.equal((await fs.stat(path.join(sqlite, name))).nlink, 1);
  assert.deepEqual(
    host
      .prepare('SELECT value FROM items')
      .all()
      .map(row => row.value),
    ['newer']
  );
});

import { finishCodexTask } from '../src/codex-state/forks.mjs';
import { codexStatePaths } from '../src/codex-state/shared.mjs';
import { settlementHealth } from '../src/codex-state/settlement.mjs';
import { settleRemovedForks } from '../src/lib/docker/isolation/failed-launch-cleanup.mjs';
test('failed settlement is visible separately and retries only when due, compatible and without writers', { timeout: 15000 }, async t => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'settlement-'));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  const { sqlite } = codexStatePaths(homeDir);
  const sessionId = 'stopped';
  const name = 'future_1.sqlite';
  await fs.mkdir(sqlite, { recursive: true });
  const db = new DatabaseSync(path.join(sqlite, name));
  t.after(() => db.close());
  db.exec('CREATE TABLE entries(id TEXT PRIMARY KEY)');
  const work = await prepareTaskDatabases({ sqlite, sessionId });
  const task = new DatabaseSync(path.join(work, name));
  task.exec("ALTER TABLE entries ADD COLUMN feature TEXT; INSERT INTO entries VALUES('task','new')");
  task.close();
  assert.equal(await finishCodexTask({ homeDir, sessionId }), false);
  const { forks, backlog } = await settlementHealth(homeDir);
  assert.equal(backlog, 1);
  assert.equal(forks[0].cause, 'SCHEMA_MISMATCH');
  assert.ok(forks[0].bytes > 0);
  let active = ['stopped-resume-2'];
  const retry = now => settleRemovedForks({ homeDir, now: () => now, runnerProvider: async () => ({ inspectDockerContainerState: async () => 'removed', listRunningDockerNames: async () => active }) });
  await retry(forks[0].retryAt - 1);
  assert.equal((await settlementHealth(homeDir)).forks[0].attempt, 1);
  db.exec('ALTER TABLE entries ADD COLUMN feature TEXT');
  await retry(forks[0].retryAt + 1);
  assert.equal((await settlementHealth(homeDir)).backlog, 1);
  active = [];
  await retry(forks[0].retryAt + 1);
  assert.deepEqual((await settlementHealth(homeDir)).forks, []);
  assert.equal(db.prepare('SELECT feature FROM entries').get().feature, 'new');
});

test('an older retained writer can resume after a host adds nullable metadata without losing host values', async t => {
  const sqlite = await fs.mkdtemp(path.join(os.tmpdir(), 'metadata-upgrade-'));
  const options = { sqlite, sessionId: 'legacy', env: {}, retain: true };
  t.after(() => Promise.all([sqlite, sqlite + '-forks'].map(dir => fs.rm(dir, { force: true, recursive: true }))));
  const name = 'notes_1.sqlite';
  const host = new DatabaseSync(path.join(sqlite, name));
  t.after(() => host.close());
  host.exec("CREATE TABLE notes(id TEXT PRIMARY KEY, body TEXT); INSERT INTO notes VALUES('a','base'),('b','base')");
  const work = await prepareTaskDatabases(options);
  const task = new DatabaseSync(path.join(work, name));
  t.after(() => task.close());
  host.exec("ALTER TABLE notes ADD COLUMN metadata TEXT; UPDATE notes SET metadata='host'; INSERT INTO notes VALUES('c','new','host')");
  task.exec("UPDATE notes SET body='edited' WHERE id='a'; DELETE FROM notes WHERE id='b'; INSERT INTO notes VALUES('c','task'),('d','old')");
  // Independent inserts for c disagree. Resolve the content explicitly
  // before retrying, keeping the column unknown to the old writer.
  await assert.rejects(mergeTaskDatabases(options), { code: 'SQLITE_HISTORY_CONFLICT' });
  assert.equal(host.prepare("SELECT body FROM notes WHERE id='c'").get().body, 'new');
  assert.equal(task.prepare("SELECT body FROM notes WHERE id='c'").get().body, 'task');
  host.exec("UPDATE notes SET body='task' WHERE id='c'");
  await mergeTaskDatabases(options);
  assert.equal(host.prepare("SELECT group_concat(id || ':' || body || ':' || coalesce(metadata,'-') ORDER BY id) AS result FROM notes").get().result, 'a:edited:host,b:base:host,c:task:host,d:old:-');
  for (const dir of [work, path.join(work, '..', 'base')]) {
    const old = new DatabaseSync(path.join(dir, name), { readOnly: true });
    try {
      assert.equal(old.prepare('PRAGMA table_info(notes)').all().length, 2);
    } finally {
      old.close();
    }
  }
  host.exec("UPDATE notes SET metadata='again'");
  task.exec("UPDATE notes SET body='resumed' WHERE id='a'");
  await mergeTaskDatabases(options);
  assert.equal(host.prepare("SELECT body || ':' || metadata AS result FROM notes WHERE id='a'").get().result, 'resumed:again');
  host.exec('ALTER TABLE notes ADD COLUMN required INTEGER NOT NULL DEFAULT 1');
  task.exec("INSERT INTO notes VALUES('e','kept')");
  await assert.rejects(mergeTaskDatabases(options), /Incompatible Codex schemas/);
  assert.equal(host.prepare("SELECT count(*) AS n FROM notes WHERE id='e'").get().n, 0);
  assert.equal(task.prepare("SELECT body FROM notes WHERE id='e'").get().body, 'kept');
});

for (const conflict of ['dropped column', 'ordered page', 'trigger', 'user version']) {
  test('retains incompatible legacy writer on ' + conflict, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-column-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const sqlite = path.join(root, 'store');
    await fs.mkdir(sqlite);
    const name = 'queue_1.sqlite';
    const options = { sqlite, sessionId: 'task', env: {} };
    const host = new DatabaseSync(path.join(sqlite, name));
    t.after(() => host.close());
    host.exec('CREATE TABLE queue(id TEXT PRIMARY KEY, parent TEXT, page INTEGER' + (conflict === 'ordered page' ? ', UNIQUE(parent, page)' : '') + ')');
    if (conflict === 'trigger') host.exec('CREATE TRIGGER observe AFTER INSERT ON queue BEGIN SELECT 1; END');
    const add = "ALTER TABLE queue ADD COLUMN extra TEXT; INSERT INTO queue VALUES('item','host',1,'retain')";
    if (conflict === 'dropped column') host.exec(add);
    const work = await prepareTaskDatabases(options);
    const task = new DatabaseSync(path.join(work, name));
    t.after(() => task.close());
    if (conflict === 'dropped column') task.exec('ALTER TABLE queue DROP COLUMN extra');
    else host.exec(add);
    if (conflict === 'user version') host.exec('PRAGMA user_version=2');
    task.exec("INSERT INTO queue VALUES('new','task',2)");
    await assert.rejects(mergeTaskDatabases(options), /Incompatible Codex schemas/);
    assert.equal(host.prepare('SELECT group_concat(extra) AS data FROM queue').get().data, 'retain');
    assert.equal(host.prepare('SELECT count(*) AS n FROM queue').get().n, 1);
    assert.equal(task.prepare("SELECT parent FROM queue WHERE id='new'").get().parent, 'task');
    await fs.stat(path.join(work, name));
  });
}

test('markerless upgrade checks launcher and last writer, survives lock refusal and settles a failed attempt once', { timeout: 15000 }, async t => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-settlement-'));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  const { sqlite } = codexStatePaths(homeDir);
  const sessionId = 'anygram';
  const work = await prepareTaskDatabases({ sqlite, sessionId });
  const db = new DatabaseSync(path.join(work, 'notes_1.sqlite'));
  db.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY,body TEXT); INSERT INTO notes VALUES(1,'retained')");
  db.close();
  const health = () => settlementHealth(homeDir);
  assert.equal((await health()).degraded, true);
  assert.equal((await settlementHealth(homeDir, new Set([sessionId]))).degraded, false);
  assert.equal((await health()).backlog, 1);
  const id = 'a'.repeat(64);
  const status = { exists: true, uuid: 'a83aba53-21a9-430c-91c7-82aa5e5448af', status: 'failed', exitCode: 137, isolation: 'docker', sessionName: sessionId, processIds: { containerId: id } };
  let active = [sessionId + '-resume-1'];
  let removed = false;
  let queries = 0;
  const runnerProvider = async () => ({
    querySessionStatus: async () => {
      queries++;
      return status;
    },
    inspectDockerContainerState: async name => (name === id && !removed ? 'exited' : 'removed'),
    listRunningDockerNames: async () => active,
  });
  const poll = () => settleRemovedForks({ homeDir, runnerProvider, now: () => Number.MAX_SAFE_INTEGER });
  await poll();
  assert.ok(queries);
  removed = true;
  await poll();
  assert.equal((await health()).forks[0].status, 'unconfirmed');
  active = [];
  const lock = path.join(sqlite, '.maintenance', 'history.lock');
  await fs.chmod(lock, 0o644);
  await poll();
  assert.equal((await health()).forks[0].status, 'failed');
  await fs.chmod(lock, 0o600);
  status.processIds.containerId = 'b'.repeat(64);
  await poll();
  assert.equal((await health()).forks[0].attempt, 1);
  status.processIds.containerId = id;
  await poll();
  await poll();
  assert.deepEqual(await health(), { degraded: false, backlog: 0, oldestMs: 0, forks: [] });
  const shared = new DatabaseSync(path.join(sqlite, 'notes_1.sqlite'), { readOnly: true });
  t.after(() => shared.close());
  assert.deepEqual(
    shared
      .prepare('SELECT body FROM notes')
      .all()
      .map(row => row.body),
    ['retained']
  );
  assert.equal(status.status, 'failed');
});
