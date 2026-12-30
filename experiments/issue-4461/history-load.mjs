// Synthetic composite keys and large per-turn payloads. Both forks and
// canonical history independently allocate the same next integer ID.
import { performance } from 'node:perf_hooks';
import { setInterval, clearInterval } from 'node:timers';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareTaskDatabases, mergeTaskDatabases } from '../../src/codex-state/forks.mjs';
import { withCodexStorage } from '../../src/codex-state/storage-lock.mjs';

function usingDB(directory, fn) {
  const db = new DatabaseSync(join(directory, 'turn_metadata_1.sqlite'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
function check(directory, parents, final = false) {
  return usingDB(directory, db => {
    const keys = db
      .prepare("SELECT label FROM turns WHERE label <> 'base' ORDER BY label")
      .all()
      .map(r => r.label);
    assert.ok(keys.includes('host'));
    if (final) assert.deepEqual(keys, ['host', 'task-1', 'task-2']);
    assert.equal(db.prepare('SELECT count(*) n FROM turns').get().n, parents + keys.length);
    assert.equal(db.prepare('SELECT count(*) n FROM facts').get().n, parents * 64 + keys.length);
    assert.equal(db.prepare("SELECT count(*) n FROM facts JOIN turns ON turns.id=facts.turn WHERE label <> 'base' AND payload=label").get().n, keys.length);
    assert.equal(db.prepare("SELECT count(*) n FROM facts WHERE typeof(payload)='blob' AND length(payload)=160").get().n, parents * 64);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return keys;
  });
}

export async function verifyHistoryLoad(long = false) {
  const root = await mkdtemp(join(tmpdir(), 'history-test-'));
  const sqlite = join(root, 'store');
  const options = sessionId => ({ sessionId, sqlite, env: {} });
  const parents = long ? 1050 : 128;
  const put = (directory, label) =>
    usingDB(directory, db => {
      db.prepare('INSERT INTO turns VALUES (?,?)').run(parents + 1, label);
      db.prepare('INSERT INTO facts VALUES (?,0,0,?)').run(parents + 1, label);
    });
  try {
    await mkdir(sqlite);
    usingDB(sqlite, db =>
      db.exec(`
   CREATE TABLE turns(id INTEGER PRIMARY KEY, label TEXT);
   CREATE TABLE facts(turn INTEGER REFERENCES turns(id), ordinal INTEGER, fact_index INTEGER, payload BLOB, PRIMARY KEY(turn,ordinal,fact_index));
   WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<${parents})
    INSERT INTO turns SELECT n,'base' FROM ids;
   INSERT INTO facts SELECT a.id,0,b.id,zeroblob(160) FROM turns a JOIN turns b ON b.id<=64;`)
    );
    for (const name of ['task-1', 'task-2']) put(await prepareTaskDatabases(options(name)), name);
    put(sqlite, 'host');
    const ready = Promise.withResolvers();
    const holder = withCodexStorage(sqlite, async () => {
      ready.resolve();
      await delay(long ? 305000 : 100);
    });
    await Promise.race([ready.promise, holder]);
    const start = performance.now();
    let last = start,
      maxGap = 0,
      ticks = 0;
    const tick = () => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
      ticks++;
    };
    const timer = setInterval(tick, long ? 100 : 10);
    let launch;
    try {
      const results = await Promise.allSettled([holder, mergeTaskDatabases({ ...options('task-1'), retain: true }), mergeTaskDatabases(options('task-2')), prepareTaskDatabases(options('launch'))]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      assert.equal(results[1].value, true);
      assert.equal(results[2].value, true);
      launch = results[3].value;
      assert.equal(await mergeTaskDatabases({ ...options('task-1'), retain: true }), true);
      assert.equal(await mergeTaskDatabases(options('task-1')), true);
      tick();
    } finally {
      clearInterval(timer);
    }
    assert.ok(ticks >= (long ? 2900 : 2));
    assert.ok(maxGap < 1000, 'maintenance blocked the timer for ' + maxGap + 'ms');
    if (long) assert.ok(last - start > 300000);
    const snapshot = check(launch, parents);
    check(sqlite, parents, true);
    assert.equal(await mergeTaskDatabases(options('launch')), true);
    check(sqlite, parents, true);
    return { ticks, elapsedMs: Math.round(last - start), maxGapMs: Math.round(maxGap), rows: parents * 64 + 3, snapshot };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
