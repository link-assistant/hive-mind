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
import { finishFailedLaunchCodexFork } from '../src/lib/docker/isolation/failed-launch-cleanup.mjs';
import { prepareCodexForkCompletionCleanup } from '../src/lib/sessions/monitor/codex-sqlite-cleanup.mjs';
import { __setIsolationRunnerForTests, getTrackedSessionInfo, monitorSessions, resetSessionMonitorForTests, trackSession } from '../src/lib/sessions/monitor/index.mjs';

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
    const action = { applies: true, successful: true, preservation: { id: 'a'.repeat(64), current: async () => true }, shouldRemove: true, containerName };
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

test('schema-driven merge handles arbitrary table names, columns, natural keys and local ID graphs', async t => {
  const { sqlite, task } = await fixture(t);
  execute(
    sqlite,
    'records_7.sqlite',
    `CREATE TABLE records(id INTEGER PRIMARY KEY,key TEXT NOT NULL UNIQUE,title TEXT,updated_at_ms INTEGER);
    CREATE TABLE attachments(id INTEGER PRIMARY KEY AUTOINCREMENT,record_id INTEGER NOT NULL REFERENCES records(id),name TEXT,extra TEXT);
    INSERT INTO records VALUES (1,'seed','initial',0)`
  );
  for (const id of ['a', 'b']) {
    const work = await prepareTaskDatabases(task(id));
    execute(
      work,
      'records_7.sqlite',
      `INSERT INTO records VALUES (2,'${id}','record ${id}',1);
      INSERT INTO attachments(record_id,name,extra) VALUES (2,'${id}.txt','column added')`
    );
  }
  for (const id of ['a', 'b']) await mergeTaskDatabases(task(id));
  const db = new DatabaseSync(path.join(sqlite, 'records_7.sqlite'));
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT group_concat(key, ',' ORDER BY id) AS value FROM records").get().value, 'seed,a,b');
  assert.equal(db.prepare("SELECT group_concat(records.key || ':' || attachments.name || ':' || attachments.extra, ',' ORDER BY attachments.id) AS value FROM attachments JOIN records ON records.id=attachments.record_id").get().value, 'a:a.txt:column added,b:b.txt:column added');
});

test('append tables allocate host IDs when concurrent writers collide', async t => {
  const { sqlite, task } = await fixture(t);
  execute(sqlite, 'events_4.sqlite', "CREATE TABLE audit_events(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT); INSERT INTO audit_events(payload) VALUES ('base')");
  const work = await prepareTaskDatabases(task('worker'));
  execute(work, 'events_4.sqlite', "INSERT INTO audit_events(payload) VALUES ('task')");
  execute(sqlite, 'events_4.sqlite', "INSERT INTO audit_events(payload) VALUES ('operator')");
  await mergeTaskDatabases(task('worker'));
  const db = new DatabaseSync(path.join(sqlite, 'events_4.sqlite'));
  t.after(() => db.close());
  assert.deepEqual(
    db
      .prepare('SELECT payload FROM audit_events ORDER BY id')
      .all()
      .map(row => row.payload),
    ['base', 'operator', 'task']
  );
});

test('trigger-maintained counters and their source table merge without duplication', async t => {
  const { sqlite, task } = await fixture(t);
  execute(
    sqlite,
    'counters_3.sqlite',
    `CREATE TABLE work_items(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT);
    CREATE TABLE item_counters(id INTEGER PRIMARY KEY AUTOINCREMENT,total INTEGER);
    CREATE TRIGGER count_item AFTER INSERT ON work_items BEGIN INSERT INTO item_counters(total) VALUES (1); END;
    INSERT INTO work_items(name) VALUES ('base')`
  );
  const work = await prepareTaskDatabases(task('triggered'));
  execute(work, 'counters_3.sqlite', "INSERT INTO work_items(name) VALUES ('task')");
  execute(sqlite, 'counters_3.sqlite', "INSERT INTO work_items(name) VALUES ('operator')");
  await mergeTaskDatabases(task('triggered'));
  const db = new DatabaseSync(path.join(sqlite, 'counters_3.sqlite'));
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT count(*) AS value FROM work_items').get().value, 3);
  assert.equal(db.prepare('SELECT count(*) AS value FROM item_counters').get().value, 3);
  assert.equal(db.prepare('SELECT sum(total) AS value FROM item_counters').get().value, 3);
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

test('removing a retained container settles later fork writes and deletes the fork', async t => {
  const { homeDir, sqlite, task } = await fixture(t);
  const work = await prepareTaskDatabases(task('kept'));
  execute(work, state, "CREATE TABLE threads(id TEXT PRIMARY KEY); INSERT INTO threads VALUES ('first')");
  assert.equal(await finishCodexTask({ homeDir, sessionId: 'kept', retain: true }), true);
  execute(work, state, "INSERT INTO threads VALUES ('late')");
  let dockerState = 'exited';
  resetSessionMonitorForTests();
  __setIsolationRunnerForTests({ inspectDockerContainerState: async () => dockerState, listRunningDockerNames: async () => [] });
  t.after(() => {
    resetSessionMonitorForTests();
    __setIsolationRunnerForTests(null);
  });
  trackSession('kept', { isolationBackend: 'docker', sessionId: 'kept', dockerContainerName: 'kept', tool: 'codex', retainedForResume: true, startTime: new Date() });
  await monitorSessions({}, false, { homeDir });
  await fs.stat(work);
  dockerState = 'removed';
  await monitorSessions({}, false, { homeDir });
  await assert.rejects(fs.stat(work), { code: 'ENOENT' });
  assert.equal(getTrackedSessionInfo('kept'), null);
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.deepEqual(
    db
      .prepare('SELECT id FROM threads ORDER BY id')
      .all()
      .map(row => row.id),
    ['first', 'late']
  );
});

test('a failed late merge retains the fork when its retained container is removed', async t => {
  const { homeDir, sqlite, task } = await fixture(t);
  execute(sqlite, state, "CREATE TABLE threads(id TEXT PRIMARY KEY); INSERT INTO threads VALUES ('host')");
  const work = await prepareTaskDatabases(task('broken-retained'));
  execute(work, state, 'ALTER TABLE threads ADD COLUMN incompatible TEXT');
  resetSessionMonitorForTests();
  __setIsolationRunnerForTests({ inspectDockerContainerState: async () => 'removed', listRunningDockerNames: async () => [] });
  t.after(() => {
    resetSessionMonitorForTests();
    __setIsolationRunnerForTests(null);
  });
  trackSession('broken-retained', { isolationBackend: 'docker', sessionId: 'broken-retained', dockerContainerName: 'broken-retained', tool: 'codex', retainedForResume: true, startTime: new Date() });
  await monitorSessions({}, false, { homeDir });
  await fs.stat(work);
  assert.equal(getTrackedSessionInfo('broken-retained'), null);
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT id FROM threads').get().id, 'host');
});

test('a failed Docker launch settles its fork only after the container is stopped', async t => {
  const { homeDir, sqlite, task } = await fixture(t);
  execute(sqlite, state, "CREATE TABLE threads(id TEXT PRIMARY KEY); INSERT INTO threads VALUES ('host')");
  const work = await prepareTaskDatabases(task('launch-failed'));
  execute(work, state, "INSERT INTO threads VALUES ('task')");
  assert.equal(await finishFailedLaunchCodexFork({ homeDir, sessionId: 'launch-failed', inspectContainerState: async () => 'running' }), false);
  await fs.stat(work);
  assert.equal(await finishFailedLaunchCodexFork({ homeDir, sessionId: 'launch-failed', inspectContainerState: async () => 'removed' }), false);
  await fs.stat(work);
  const stopped = { homeDir, sessionId: 'launch-failed', inspectContainerState: async () => 'exited', runner: { listRunningDockerNames: async () => [] } };
  assert.equal(await finishFailedLaunchCodexFork({ ...stopped, removeContainer: async () => ({ success: false }) }), false);
  await fs.stat(work);
  assert.equal(
    await finishFailedLaunchCodexFork({
      ...stopped,
      removeContainer: async (name, verbose, options) => {
        assert.equal(name, 'launch-failed');
        assert.equal(options.force, false);
        return { success: true };
      },
    }),
    true
  );
  await assert.rejects(fs.stat(work), { code: 'ENOENT' });
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.deepEqual(
    db
      .prepare('SELECT id FROM threads ORDER BY id')
      .all()
      .map(row => row.id),
    ['host', 'task']
  );
});

test('arbitrary projection tables merge extra columns and ordered rows without sharing page slots', async t => {
  const { sqlite, task } = await fixture(t);
  const schema = `CREATE TABLE rollout_progress_state(thread_id TEXT PRIMARY KEY,next_rollout_byte_offset INTEGER,metadata TEXT);
    CREATE TABLE rollout_page_entries(thread_id TEXT NOT NULL,entry_id TEXT NOT NULL,page INTEGER NOT NULL,detail TEXT,
      PRIMARY KEY(thread_id,entry_id),UNIQUE(thread_id,page));`;
  const long = await prepareTaskDatabases(task('long'));
  execute(
    long,
    history,
    `${schema}
    INSERT INTO rollout_progress_state VALUES ('shared',100,'from long'),('long',1,'from long');
    INSERT INTO rollout_page_entries VALUES ('shared','long',1,'long detail'),('long','local',1,'local detail');`
  );
  const short = await prepareTaskDatabases(task('short'));
  execute(
    short,
    history,
    `${schema}
    INSERT INTO rollout_progress_state VALUES ('shared',10,'from short'),('short',1,'from short');
    INSERT INTO rollout_page_entries VALUES ('shared','short',1,'short detail'),('short','local',1,'local detail');`
  );
  await mergeTaskDatabases(task('long'));
  await mergeTaskDatabases(task('short'));
  const db = new DatabaseSync(path.join(sqlite, history));
  t.after(() => db.close());
  assert.deepEqual(
    db
      .prepare('SELECT thread_id,next_rollout_byte_offset,metadata FROM rollout_progress_state ORDER BY thread_id')
      .all()
      .map(row => [row.thread_id, row.next_rollout_byte_offset, row.metadata]),
    [
      ['long', 1, 'from long'],
      ['shared', 100, 'from long'],
      ['short', 1, 'from short'],
    ]
  );
  assert.deepEqual(
    db
      .prepare('SELECT thread_id,entry_id,page,detail FROM rollout_page_entries ORDER BY thread_id,entry_id')
      .all()
      .map(row => [row.thread_id, row.entry_id, row.page, row.detail]),
    [
      ['long', 'local', 1, 'local detail'],
      ['shared', 'long', 1, 'long detail'],
      ['short', 'local', 1, 'local detail'],
    ]
  );
});

test('launch-unobserved completion defers fork settlement until its container is removed', async t => {
  const { homeDir, sqlite, task } = await fixture(t);
  const work = await prepareTaskDatabases(task('unobserved'));
  execute(work, state, "CREATE TABLE threads(id TEXT PRIMARY KEY); INSERT INTO threads VALUES ('late')");
  const action = { applies: true, containerName: 'unobserved', shouldRemove: true, containerRemoved: false };
  let dockerState = 'running';
  const runner = { inspectDockerContainerState: async () => dockerState, listRunningDockerNames: async () => [] };
  await prepareCodexForkCompletionCleanup({ action, sessionInfo: { tool: 'codex' }, launchUnobserved: true, homeDir, runner });
  await fs.stat(work);
  await assert.rejects(fs.stat(path.join(sqlite, state)), { code: 'ENOENT' });
  await action.removeCodexFork();
  await fs.stat(work);
  dockerState = 'removed';
  await action.removeCodexFork();
  await assert.rejects(fs.stat(work), { code: 'ENOENT' });
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT id FROM threads').get().id, 'late');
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

test('deferred failed launches survive restart and wait for every snapshot writer', async t => {
  const { homeDir, sqlite, task } = await fixture(t);
  const work = await prepareTaskDatabases(task('orphan'));
  execute(work, state, "CREATE TABLE events(id TEXT PRIMARY KEY); INSERT INTO events VALUES ('first')");
  for (const status of ['paused', 'running', 'restarting', null]) {
    assert.equal(await finishFailedLaunchCodexFork({ homeDir, sessionId: 'orphan', inspectContainerState: async () => status }), false);
  }
  let live = ['orphan-resume-1'];
  const isolationRunner = { inspectDockerContainerState: async () => 'removed', listRunningDockerNames: async () => live };
  await monitorSessions({}, false, { homeDir, isolationRunner });
  await assert.rejects(fs.stat(path.join(sqlite, state)), { code: 'ENOENT' });
  execute(work, state, "INSERT INTO events VALUES ('late')");
  live = [];
  await monitorSessions({}, false, { homeDir, isolationRunner });
  await assert.rejects(fs.stat(work), { code: 'ENOENT' });
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT count(*) AS n FROM events').get().n, 2);
});

test('a stale terminal report cannot merge a live writer and failed removal defers cleanup', async t => {
  const { applyDockerTaskContainerCompletionAction } = await import('../src/lib/sessions/monitor/index.mjs');
  const { homeDir, sqlite, task } = await fixture(t);
  const work = await prepareTaskDatabases(task('busy'));
  execute(work, state, 'CREATE TABLE data(id INTEGER PRIMARY KEY); INSERT INTO data VALUES (1)');
  const action = { applies: true, containerName: 'busy', shouldRemove: true, containerRemoved: true };
  await prepareCodexForkCompletionCleanup({ action, sessionInfo: { tool: 'codex' }, homeDir, runner: { inspectDockerContainerState: async () => 'running' } });
  await applyDockerTaskContainerCompletionAction(action, { removeDockerContainer: async () => ({ success: false }) });
  await assert.rejects(fs.stat(path.join(sqlite, state)), { code: 'ENOENT' });
  await fs.stat(work);
  await monitorSessions({}, false, { homeDir, isolationRunner: { inspectDockerContainerState: async () => 'removed', listRunningDockerNames: async () => [] } });
  await assert.rejects(fs.stat(work), { code: 'ENOENT' });
  await fs.stat(path.join(sqlite, state));
});

test('remap colliding local IDs across generations and resume without losing nullable relationships', async t => {
  const { sqlite, task } = await fixture(t);
  execute(
    sqlite,
    state,
    `CREATE TABLE "order"(id INTEGER PRIMARY KEY AUTOINCREMENT, "key" TEXT NOT NULL UNIQUE);
    CREATE TABLE child(id INTEGER PRIMARY KEY AUTOINCREMENT,owner INTEGER REFERENCES "order", label TEXT);
    CREATE TABLE leaf(name TEXT PRIMARY KEY, ref INTEGER REFERENCES child(id));`
  );
  const work = await prepareTaskDatabases(task('graph'));
  for (const [dir, key] of [
    [sqlite, 'host'],
    [work, 'task'],
  ]) {
    execute(
      dir,
      state,
      `INSERT INTO "order"("key") VALUES ('${key}');
      INSERT INTO child(owner,label) VALUES (1,'${key}'),(NULL,'${key} orphan');
      INSERT INTO leaf VALUES ('${key}',1)`
    );
  }
  await mergeTaskDatabases({ ...task('graph'), retain: true });
  execute(work, state, "UPDATE child SET label='resumed' WHERE id=1; INSERT INTO leaf VALUES ('after',1)");
  await mergeTaskDatabases(task('graph'));
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.deepEqual(
    db
      .prepare('SELECT name,label,"key" FROM leaf JOIN child ON child.id=ref JOIN "order" ON owner="order".id ORDER BY name')
      .all()
      .map(row => Object.values(row)),
    [
      ['after', 'resumed', 'task'],
      ['host', 'host', 'host'],
      ['task', 'resumed', 'task'],
    ]
  );
  assert.equal(db.prepare('SELECT count(*) n FROM child WHERE owner IS NULL').get().n, 2);
});

test('nullable child rows, non-autoincrement trigger counters and quoted names survive concurrent inserts', async t => {
  const { sqlite, task } = await fixture(t);
  execute(
    sqlite,
    state,
    `CREATE TABLE parent(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL);
    CREATE TABLE "group"(k TEXT PRIMARY KEY, "from" INTEGER REFERENCES parent(id));
    CREATE TABLE "item ""count"""(k TEXT PRIMARY KEY,n INTEGER);
    INSERT INTO "item ""count""" VALUES ('all',0);
    CREATE TRIGGER bump AFTER INSERT ON "group" BEGIN UPDATE "item ""count""" SET n=n+1; END;`
  );
  const work = await prepareTaskDatabases(task('count'));
  execute(work, state, `INSERT INTO "group" VALUES ('task',NULL)`);
  execute(sqlite, state, `INSERT INTO "group" VALUES ('host',NULL)`);
  await mergeTaskDatabases(task('count'));
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT count(*) n FROM "group"').get().n, 2);
  assert.equal(db.prepare('SELECT n FROM "item ""count"""').get().n, 2);
});

test('refuse incompatible constraints and trigger programs even when columns match', async t => {
  const { sqlite, task } = await fixture(t);
  execute(sqlite, state, 'CREATE TABLE versions(id INTEGER PRIMARY KEY,n INTEGER CHECK(n>=0)); INSERT INTO versions VALUES(1,1)');
  for (const [id, sql] of [
    ['constraint', 'DROP TABLE versions; CREATE TABLE versions(id INTEGER PRIMARY KEY,n INTEGER CHECK(n>=1))'],
    ['trigger', 'CREATE TRIGGER damage AFTER INSERT ON versions BEGIN DELETE FROM versions; END'],
    ['version', 'PRAGMA user_version=9'],
  ]) {
    const work = await prepareTaskDatabases(task(id));
    execute(work, state, sql);
    await assert.rejects(mergeTaskDatabases(task(id)), /Incompatible Codex schemas/);
    await fs.stat(work);
  }
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT n FROM versions').get().n, 1);
});

test('never cascade a fork deletion through a concurrent host child', async t => {
  const { sqlite, task } = await fixture(t);
  execute(sqlite, state, "CREATE TABLE roots(id TEXT PRIMARY KEY); CREATE TABLE children(id TEXT PRIMARY KEY,root TEXT REFERENCES roots ON DELETE CASCADE); INSERT INTO roots VALUES('root')");
  const work = await prepareTaskDatabases(task('cascade'));
  execute(work, state, 'DELETE FROM roots');
  execute(sqlite, state, "INSERT INTO children VALUES('late','root')");
  await assert.rejects(mergeTaskDatabases(task('cascade')), /foreign key/i);
  await fs.stat(work);
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT id FROM children').get().id, 'late');
});

test('discover renamed projection keys and preserve member-only updates independently of unrelated tables', async t => {
  const { sqlite, task } = await fixture(t);
  execute(
    sqlite,
    history,
    `CREATE TABLE cursor("stream name" TEXT PRIMARY KEY, next_byte_offset INTEGER, tag TEXT);
    CREATE TABLE pages("stream name" TEXT, id TEXT, page INTEGER, detail TEXT, PRIMARY KEY("stream name",id), UNIQUE("stream name",page));
    CREATE TABLE metrics("stream name" TEXT, id TEXT PRIMARY KEY, page_count INTEGER);
    INSERT INTO cursor VALUES ('stream',1,'v1'),('same',1,'v1');
    INSERT INTO pages VALUES ('stream','base',1,'first'),('same','kept',1,'initial')`
  );
  const long = await prepareTaskDatabases(task('longer'));
  const short = await prepareTaskDatabases(task('shorter'));
  execute(long, history, "UPDATE cursor SET next_byte_offset=20 WHERE tag='v1' AND [stream name]='stream'; INSERT INTO pages VALUES ('stream','long',2,'second'); INSERT INTO metrics VALUES ('stream','host',2)");
  execute(short, history, "UPDATE cursor SET next_byte_offset=10 WHERE [stream name]='stream'; INSERT INTO pages VALUES ('stream','short',2,'wrong'); UPDATE pages SET detail='revised' WHERE id='kept'");
  await mergeTaskDatabases(task('longer'));
  await mergeTaskDatabases(task('shorter'));
  const db = new DatabaseSync(path.join(sqlite, history));
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT group_concat(detail ORDER BY id) value FROM pages').get().value, 'first,revised,second');
  assert.equal(db.prepare('SELECT count(*) n FROM metrics').get().n, 1);
});

test('unchanged launch can retire without replaying or opening a transaction on a newer host', async t => {
  const { sqlite, task } = await fixture(t);
  execute(sqlite, state, "CREATE TABLE versions(id TEXT PRIMARY KEY); INSERT INTO versions VALUES('old')");
  const work = await prepareTaskDatabases(task('idle'));
  execute(sqlite, state, "ALTER TABLE versions ADD COLUMN extra TEXT; UPDATE versions SET extra='new'");
  const logs = [];
  await mergeTaskDatabases({ ...task('idle'), verbose: true, warn: line => logs.push(line) });
  assert.match(logs.join(' '), /unchanged/);
  await assert.rejects(fs.stat(work), { code: 'ENOENT' });
});

test('checkpoint metadata does not replace concurrent pages at the same offset', async t => {
  const { sqlite, task } = await fixture(t);
  execute(
    sqlite,
    history,
    `CREATE TABLE cursor(stream TEXT PRIMARY KEY, next_offset INTEGER, tag TEXT);
    CREATE TABLE pages(stream TEXT, page INTEGER, detail TEXT, PRIMARY KEY(stream,page));
    INSERT INTO cursor VALUES ('s',1,'initial');
    INSERT INTO pages VALUES ('s',1,'first')`
  );
  const work = await prepareTaskDatabases(task('same-offset'));
  execute(work, history, "UPDATE cursor SET tag='task'");
  execute(sqlite, history, "UPDATE pages SET detail='host'");
  await mergeTaskDatabases(task('same-offset'));
  const db = new DatabaseSync(path.join(sqlite, history));
  t.after(() => db.close());
  assert.deepEqual(Object.values(db.prepare('SELECT tag,detail FROM cursor JOIN pages USING(stream)').get()), ['task', 'host']);
});

test('a trigger-maintained field does not hide unrelated edits in the same row', async t => {
  const { sqlite, task } = await fixture(t);
  execute(
    sqlite,
    state,
    `CREATE TABLE stats(k TEXT PRIMARY KEY, title TEXT, n INTEGER);
    INSERT INTO stats VALUES ('all','initial',0);
    CREATE TABLE events(k TEXT PRIMARY KEY);
    CREATE TRIGGER bump AFTER INSERT ON events BEGIN UPDATE stats SET n=n+1; END`
  );
  const work = await prepareTaskDatabases(task('stats'));
  execute(work, state, "INSERT INTO events VALUES ('task'); UPDATE stats SET title='new'");
  execute(sqlite, state, "INSERT INTO events VALUES ('host')");
  await mergeTaskDatabases(task('stats'));
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.deepEqual(Object.values(db.prepare('SELECT title,n FROM stats').get()), ['new', 2]);
});

test('a conflicting unique constraint cannot silently replace a different host row', async t => {
  const { sqlite, task } = await fixture(t);
  execute(sqlite, state, 'CREATE TABLE entries(k TEXT PRIMARY KEY, number INTEGER UNIQUE ON CONFLICT REPLACE)');
  const work = await prepareTaskDatabases(task('conflict'));
  execute(work, state, "INSERT INTO entries VALUES ('task',1)");
  execute(sqlite, state, "INSERT INTO entries VALUES ('host',1)");
  await assert.rejects(mergeTaskDatabases(task('conflict')), /UNIQUE/);
  await fs.stat(work);
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT k FROM entries').get().k, 'host');
});

test('retain an orphaned journal for a newly created database', async t => {
  const { task } = await fixture(t);
  const work = await prepareTaskDatabases(task('orphaned'));
  await fs.writeFile(path.join(work, 'future_7.sqlite-wal'), 'partial');
  await assert.rejects(mergeTaskDatabases(task('orphaned')), /orphaned/i);
  await fs.stat(work);
});

test('exit card precedes history merge and survives replay without duplicate delivery or lost rows', async t => {
  const { homeDir, sqlite, task } = await fixture(t);
  const work = await prepareTaskDatabases(task('replay'));
  execute(work, state, "CREATE TABLE threads(id TEXT PRIMARY KEY); INSERT INTO threads VALUES ('retained')");
  const reports = [],
    cards = [];
  let snapshot;
  const prepare = async sessionInfo =>
    prepareCodexForkCompletionCleanup({
      sessionInfo,
      homeDir,
      action: { applies: true, containerName: 'replay' },
      runner: { inspectDockerContainerState: async () => 'exited', listRunningDockerNames: async () => [] },
      onFinalizing: async text => {
        cards.push(text);
        await assert.rejects(fs.stat(path.join(sqlite, state)), { code: 'ENOENT' });
      },
      persist: () => {
        snapshot = globalThis.structuredClone(sessionInfo);
      },
      logEvent: (event, fields) => reports.push({ event, ...fields }),
    });
  await prepare({ tool: 'codex', messageId: 17, terminalObservation: { endedAt: '2026-12-31T09:52:13.000Z', exitCode: 1 } });
  assert.match(cards[0], /code 1.*09:52:13/);
  assert.equal(reports[0].databases[0].name, state);
  assert.equal(reports[0].queueMs, reports[0].ticketMs + reports[0].lockWaitMs);
  await prepare(snapshot);
  assert.equal(cards.length, 1);
  assert.equal(reports[1].outcome, 'unchanged');
  const db = new DatabaseSync(path.join(sqlite, state));
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT id FROM threads').get().id, 'retained');
});

test('unsupported launchers get actionable history guidance before opening storage', async () => {
  const { checkHistoryPlatform } = await import('../src/codex-state/storage-lock.mjs');
  assert.throws(() => checkHistoryPlatform('darwin'), { code: 'ENOTSUP', message: /Linux.*flock.*non-symlink/ });
  checkHistoryPlatform('linux');
});

test('an OOM warning reaches the original card before an unrelated successful merge releases history', { timeout: 15000 }, async t => {
  const { homeDir, sqlite, task } = await fixture(t);
  const { sessionPhases, warnInterruption } = await import('../src/lib/sessions/monitor/terminal-progress.mjs');
  const { withCodexStorage } = await import('../src/codex-state/storage-lock.mjs');
  const sessions = [0, 137].map((exitCode, i) => ({ tool: 'codex', isolationBackend: 'docker', executionUuid: 'task' + i, sessionId: 'task' + i, launchAttempt: 1, messageId: i + 1, chatId: 4, terminalObservation: { exitCode, detectedAtMs: Date.now() } }));
  for (const info of sessions) {
    const work = await prepareTaskDatabases(task(info.sessionId));
    execute(work, state, "CREATE TABLE threads(id TEXT PRIMARY KEY); INSERT INTO threads VALUES ('" + info.executionUuid + "')");
  }
  const edits = [],
    timings = [];
  let release;
  const hold = new Promise(resolve => {
    release = resolve;
  });
  const locked = Promise.withResolvers();
  const writer = withCodexStorage(sqlite, async () => {
    locked.resolve();
    await hold;
  });
  await Promise.race([locked.promise, writer]);
  const waiting = sessions.map(() => Promise.withResolvers());
  const jobs = sessions.map(async (sessionInfo, i) => {
    const persist = () => {
      if (sessionInfo.terminalObservation.database === 'waiting') waiting[i].resolve();
    };
    const logEvent = (event, fields) => {
      if (event === 'session_history_finalized') timings.push(fields);
    };
    const bot = {
      telegram: {
        editMessageText: async (chat, id, _, text) => {
          edits.push({ id, text });
          return { chat: { id: chat }, message_id: id, text };
        },
      },
    };
    const { exitCode } = sessionInfo.terminalObservation;
    await warnInterruption({ bot, sessionInfo, sessionName: sessionInfo.sessionId, persist, logEvent, statusResult: { exitCode, oomKilled: i === 1 } });
    await prepareCodexForkCompletionCleanup({ sessionInfo, homeDir, action: { applies: true, containerName: sessionInfo.sessionId }, runner: { inspectDockerContainerState: async () => 'exited', listRunningDockerNames: async () => [] }, persist, logEvent, onFinalizing: text => edits.push({ id: i + 1, text }) });
  });
  try {
    await Promise.all(waiting.map(({ promise }, i) => Promise.race([promise, jobs[i]])));
    const counts = sessionPhases([...sessions, {}, {}, {}, {}, { recoveryWait: {} }, { terminalObservation: {} }]);
    assert.deepEqual([counts.running, counts.waitingForDatabase, counts.recovering, counts.finalizing], [4, 2, 1, 1]);
    assert.equal(edits.length, 2);
    assert.match(edits.find(edit => edit.id === 2).text, /out of memory/);
    assert.equal(sessions[1].terminalObservation.warning.state, 'confirmed');
    assert.equal(timings.length, 0);
  } finally {
    release();
    await Promise.all([writer, ...jobs]);
  }
  assert.equal(timings.length, 2);
  assert.ok(timings.every(timing => timing.queueMs === timing.ticketMs + timing.lockWaitMs));
  assert.ok(sessions.every(info => info.terminalObservation.database === 'settled'));
});
