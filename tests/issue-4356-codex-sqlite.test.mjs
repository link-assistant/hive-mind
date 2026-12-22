/**
 * @hive-mind-test-suite default,pr-essential
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import os from 'node:os';
import { codexStatePaths } from '../src/codex-state/shared.mjs';
import { createCodexStorageScope } from '../src/codex-state/scope.mjs';
import { ensureCodexHistory, restoreHistory } from '../src/codex-state/sqlite.mjs';
import { finishCodexTask, forkPaths, mergeTaskDatabases, prepareTaskDatabases, taskDatabaseDirectory } from '../src/codex-state/forks.mjs';
import { getDockerIsolationAuthMounts, prepareDockerIsolationHostPaths } from '../src/lib/docker/isolation/mounts.mjs';

const history = 'thread_history_1.sqlite';
const state = 'state_5.sqlite';
async function fixture(t) {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-forks-'));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  const { sqlite } = codexStatePaths(homeDir);
  await fs.mkdir(sqlite, { recursive: true, mode: 0o700 });
  const task = sessionId => ({ sqlite, sessionId, env: {} });
  return { homeDir, sqlite, task };
}

function execute(directory, name, sql) {
  const db = new DatabaseSync(path.join(directory, name));
  try {
    db.exec(sql);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    db.close();
  }
}

test('quarantine the reported header with every sidecar once and leave other files alone', async t => {
  const { sqlite } = await fixture(t);
  const bytes = Buffer.from('0d0681001b05da050fac0f580f040eb0', 'hex');
  for (const suffix of ['', '-wal', '-shm', '-journal']) await fs.writeFile(path.join(sqlite, history + suffix), bytes);
  await fs.writeFile(path.join(sqlite, state), 'unrelated');
  const warnings = [];
  const repair = () => ensureCodexHistory(sqlite, { warn: line => warnings.push(line) });
  const directories = (await Promise.all([repair(), repair()])).flat();
  assert.equal(directories.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /SQLite 26.*Quarantined.*rollouts.*lost/);
  for (const suffix of ['', '-wal', '-shm', '-journal']) assert.deepEqual(await fs.readFile(path.join(directories[0], history + suffix)), bytes);
  assert.equal(await fs.readFile(path.join(sqlite, state), 'utf8'), 'unrelated');
  execute(sqlite, history, 'CREATE TABLE history(id TEXT PRIMARY KEY)');
  assert.deepEqual(await repair(), []);
});

test('reject links and invalid configuration, distinguish damaged pages from a healthy header', async t => {
  const { sqlite } = await fixture(t);
  const file = path.join(sqlite, history);
  await fs.symlink('/dev/null', file);
  await assert.rejects(ensureCodexHistory(sqlite), /unsafe/);
  await fs.unlink(file);
  execute(sqlite, history, 'CREATE TABLE entries (id TEXT PRIMARY KEY)');
  const page = await fs.open(file, 'r+');
  await page.write(Buffer.alloc(12), 0, 12, 4096);
  await page.close();
  await assert.rejects(ensureCodexHistory(sqlite, { checkOnly: true }), /malformed/);
  assert.equal((await ensureCodexHistory(sqlite, { warn: () => {} })).length, 1);
  assert.throws(() => forkPaths(sqlite, '../other'));
  assert.throws(() => taskDatabaseDirectory(sqlite, 'a', { HIVE_MIND_CODEX_SQLITE_MODE: 'typo' }));
});

test('direct and routed Docker mounts see independent WAL snapshots and merge before resume', async t => {
  const { homeDir, sqlite, task } = await fixture(t);
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT, updated_at_ms INTEGER);
    INSERT INTO threads VALUES ('seed','initial',0),('remove','delete',0),('host','unchanged',0)`);
  const mounts = async (sessionId, useRouter) => {
    const options = { ...task(sessionId), tool: 'codex', useRouter, homeDir };
    await prepareDockerIsolationHostPaths(options);
    const list = await getDockerIsolationAuthMounts(options);
    assert.ok(!list.some(mount => mount.source === sqlite));
    return list.find(mount => mount.target.endsWith('/.hive-mind-sqlite')).source;
  };
  const a = await mounts('a', false);
  const b = await mounts('b', true);
  assert.notEqual(a, b);
  await assert.rejects(prepareTaskDatabases(task('a')), { code: 'EEXIST' });
  execute(a, state, "UPDATE threads SET title='new',updated_at_ms=3 WHERE id='seed'; INSERT INTO threads VALUES ('a','first',1)");
  execute(b, state, "UPDATE threads SET title='stale',updated_at_ms=1 WHERE id='seed'; DELETE FROM threads WHERE id='remove'; INSERT INTO threads VALUES ('b','second',1)");
  db.exec("UPDATE threads SET title='operator' WHERE id='host'");
  const rows = () =>
    db
      .prepare('SELECT title FROM threads ORDER BY id')
      .all()
      .map(row => row.title);
  assert.deepEqual(rows(), ['operator', 'delete', 'initial']);
  await Promise.all([mergeTaskDatabases({ ...task('a'), retain: true }), mergeTaskDatabases(task('b'))]);
  assert.deepEqual(rows(), ['first', 'second', 'operator', 'new']);
  execute(a, state, "INSERT INTO threads VALUES ('c','resumed',4)");
  assert.ok(await finishCodexTask({ homeDir, sessionId: 'a-resume-1' }));
  assert.deepEqual(rows(), ['first', 'second', 'resumed', 'operator', 'new']);
  assert.equal(await mergeTaskDatabases(task('a')), false);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('a snapshot recovery keeps its SQLite mount until the last writer has merged and stopped', async t => {
  const { applyDockerTaskContainerCompletionAction } = await import('../src/lib/sessions/monitor/index.mjs');
  const { homeDir, sqlite, task } = await fixture(t);
  const work = await prepareTaskDatabases(task('killed'));
  execute(work, state, "CREATE TABLE threads(id TEXT PRIMARY KEY); INSERT INTO threads VALUES('before')");
  const complete = async (containerName, killRecoveryContainerName, success = true) => {
    const action = { applies: true, shouldRemove: true, containerName };
    assert.ok(
      await finishCodexTask({
        homeDir,
        sessionId: containerName,
        deferCleanup: cleanup => {
          action.removeCodexFork = cleanup;
        },
      })
    );
    await applyDockerTaskContainerCompletionAction(action, { sessionInfo: { killRecoveryContainerName }, removeDockerContainer: async () => ({ success }) });
  };
  await complete('killed', 'killed-resume-1');
  execute(work, state, "INSERT INTO threads VALUES('after')");
  await complete('killed-resume-1', undefined, false);
  await fs.stat(work);
  await complete('killed-resume-1');
  await assert.rejects(fs.stat(work), { code: 'ENOENT' });
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT count(*) AS total FROM threads').get().total, 2);
});

test('two first runs merge complete paginated projections and retain both sets of local numeric IDs', async t => {
  const { sqlite, task } = await fixture(t);
  for (const id of ['long', 'short']) {
    const work = await prepareTaskDatabases(task(id));
    const offset = id === 'long' ? 100 : 10;
    execute(
      work,
      history,
      `CREATE TABLE thread_history_projection_state(thread_id TEXT PRIMARY KEY,next_rollout_byte_offset INTEGER);
      CREATE TABLE thread_items(thread_id TEXT, item_id TEXT, ordinal INTEGER, PRIMARY KEY(thread_id,item_id), UNIQUE(thread_id,ordinal));
      INSERT INTO thread_history_projection_state VALUES ('shared',${offset}),('${id}',1);
      INSERT INTO thread_items VALUES ('shared','${id}',1),('${id}','local',1)`
    );
    execute(work, 'logs_2.sqlite', `CREATE TABLE logs(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT); INSERT INTO logs(data) VALUES ('${id}')`);
    execute(
      work,
      'turn_metadata_1.sqlite',
      `CREATE TABLE turns(id INTEGER PRIMARY KEY,rollout TEXT,turn_id TEXT,position INTEGER,final_agent_ordinal INTEGER, UNIQUE(rollout,turn_id));
      CREATE TABLE facts(turn INTEGER REFERENCES turns(id),ordinal INTEGER,fact_index INTEGER,item_id TEXT,payload BLOB,PRIMARY KEY(turn,ordinal,fact_index));
      INSERT INTO turns VALUES(1,'rollout','${id}',0,0); INSERT INTO facts VALUES(1,1,1,'${id}',x'ff')`
    );
  }
  for (const id of ['long', 'short']) await mergeTaskDatabases(task(id));
  for (const [file, query, expected] of [
    [history, "SELECT group_concat(item_id, ',' ORDER BY thread_id) AS value FROM thread_items", 'local,long,local'],
    ['logs_2.sqlite', 'SELECT count(*) AS value FROM logs', 2],
    ['turn_metadata_1.sqlite', 'SELECT count(*) AS value FROM facts JOIN turns ON turn=id AND item_id=turn_id', 2],
  ]) {
    const db = new DatabaseSync(path.join(sqlite, file));
    assert.equal(db.prepare(query).get().value, expected);
    db.close();
  }
});

test('failed merge keeps both the host and the fork for repair', async t => {
  const { sqlite, task } = await fixture(t);
  execute(sqlite, state, 'CREATE TABLE threads(id TEXT PRIMARY KEY)');
  const work = await prepareTaskDatabases(task('incompatible'));
  execute(work, state, 'ALTER TABLE threads ADD COLUMN new_field TEXT');
  await assert.rejects(mergeTaskDatabases(task('incompatible')), /Incompatible/);
  await fs.stat(path.join(work, state));
  execute(work, state, 'DROP TABLE threads; CREATE TABLE other(id TEXT PRIMARY KEY)');
  execute(sqlite, state, 'CREATE TABLE other(id TEXT PRIMARY KEY)');
  await assert.rejects(mergeTaskDatabases(task('incompatible')), /Incompatible/);
  await fs.stat(path.join(work, state));
  execute(sqlite, state, "INSERT INTO threads VALUES ('still-original')");
});

test('never publish an incomplete first database to the host', async t => {
  const { sqlite, task } = await fixture(t);
  const work = await prepareTaskDatabases(task('new'));
  execute(work, state, 'PRAGMA foreign_keys=OFF; CREATE TABLE threads(id TEXT PRIMARY KEY); CREATE TABLE children(id TEXT PRIMARY KEY REFERENCES threads(id)); INSERT INTO children VALUES(1)');
  await assert.rejects(mergeTaskDatabases(task('new')), /foreign key/);
  await assert.rejects(fs.stat(path.join(sqlite, state)), { code: 'ENOENT' });
  await fs.stat(path.join(work, state));
});

test('restore only verified snapshots and preserve the previous history', async t => {
  const { homeDir, sqlite } = await fixture(t);
  const target = path.join(sqlite, history);
  const source = path.join(homeDir, history);
  const warnings = [];
  await fs.writeFile(target, 'previous');
  execute(homeDir, history, 'CREATE TABLE thread_items(thread_id TEXT PRIMARY KEY)');
  await assert.rejects(restoreHistory(sqlite, source), /no such table/);
  assert.equal(await fs.readFile(target, 'utf8'), 'previous');
  execute(homeDir, history, 'CREATE TABLE thread_turns(thread_id TEXT PRIMARY KEY); CREATE TABLE thread_history_projection_state(thread_id TEXT PRIMARY KEY)');
  await restoreHistory(sqlite, source, line => warnings.push(line));
  const quarantine = (await fs.readdir(sqlite)).find(name => name.startsWith('.quarantine-'));
  assert.equal(await fs.readFile(path.join(sqlite, quarantine, history), 'utf8'), 'previous');
  assert.match(warnings[0], /lose newer history/);
  assert.deepEqual(await ensureCodexHistory(sqlite), []);
});

test('colliding queue and model IDs survive independently and stale fields do not mask unrelated edits', async t => {
  const { sqlite, task } = await fixture(t);
  execute(
    sqlite,
    state,
    `CREATE TABLE session_model_ids(session_id TEXT,kind TEXT,external_key TEXT,ordinal INTEGER,initial_state TEXT,
      PRIMARY KEY(session_id,kind,external_key),UNIQUE(session_id,kind,ordinal),CHECK((ordinal=0)=(initial_state IS NOT NULL)));
    CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT, label TEXT, updated_at_ms INTEGER);
    INSERT INTO threads VALUES ('thread','initial','none',0)`
  );
  const queue = 'queue_1.sqlite';
  execute(sqlite, queue, 'CREATE TABLE queued_items(id TEXT PRIMARY KEY,thread_id TEXT,queue_order INTEGER,updated_at_ms INTEGER,UNIQUE(thread_id,queue_order))');
  for (const id of ['a', 'b']) {
    const work = await prepareTaskDatabases(task(id));
    execute(work, state, `INSERT INTO session_model_ids VALUES ('session','user','${id}',0,'initial')`);
    execute(work, state, id === 'a' ? "UPDATE threads SET title='newer',updated_at_ms=3" : "UPDATE threads SET label='independent',updated_at_ms=2");
    execute(work, queue, `INSERT INTO queued_items VALUES ('${id}','thread',1,1)`);
  }
  for (const id of ['a', 'b']) await mergeTaskDatabases(task(id));
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.deepEqual({ ...db.prepare('SELECT * FROM threads').get() }, { id: 'thread', title: 'newer', label: 'independent', updated_at_ms: 3 });
  assert.equal(db.prepare('SELECT group_concat(external_key ORDER BY ordinal) AS ids FROM session_model_ids').get().ids, 'a,b');
  db.prepare('ATTACH DATABASE ? AS queue').run(path.join(sqlite, queue));
  assert.equal(db.prepare('SELECT group_concat(id ORDER BY queue_order) AS ids FROM queue.queued_items').get().ids, 'a,b');
});

test('local scopes merge on disposal, shared mode remains explicit and failed launches release only their fork', async t => {
  const { sqlite, homeDir, task } = await fixture(t);
  const scope = createCodexStorageScope({ createScope: () => 'local', dispose: () => {} }, { HOME: homeDir });
  const { sqliteHome } = await scope.createScope({});
  assert.notEqual(sqliteHome, sqlite);
  execute(sqliteHome, state, 'CREATE TABLE threads(id TEXT PRIMARY KEY)');
  await scope.dispose();
  await scope.dispose();
  await fs.stat(path.join(sqlite, state));
  assert.equal(await prepareTaskDatabases({ ...task('shared'), env: { HIVE_MIND_CODEX_SQLITE_MODE: 'shared' } }), sqlite);
  const prepared = await prepareDockerIsolationHostPaths({ homeDir, tool: 'codex', sessionId: 'cancelled', env: {} });
  await prepared.discardUnlaunchedFork();
  await assert.rejects(fs.stat(forkPaths(sqlite, 'cancelled').root), { code: 'ENOENT' });
  await fs.stat(path.join(sqlite, state));
});
