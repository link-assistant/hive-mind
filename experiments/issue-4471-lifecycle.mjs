// Linux. Run under ulimit -d 524288 with node --max-old-space-size=96.
// Every generation and receipt belongs to this disposable synthetic home.
import process from 'node:process';
import console from 'node:console';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, lstat, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexStatePaths } from '../src/codex-state/shared.mjs';
import { prepareTaskDatabases, mergeTaskDatabases } from '../src/codex-state/forks.mjs';
import { privateAttempt } from '../src/codex-state/private.mjs';
import { confirmedRemoval } from '../src/codex-state/receipt.mjs';
import { settlementHealth } from '../src/codex-state/settlement.mjs';

const home = await mkdtemp(join(tmpdir(), 'settlement-lifecycle-'));
process.env.HIVE_MIND_STATE_DIR = join(home, 'state');
const { sqlite } = codexStatePaths(home);
async function allocated(dir) {
  let bytes = 0;
  for (const name of await readdir(dir)) {
    const file = join(dir, name);
    const stat = await lstat(file);
    assert.ok(stat.isDirectory() || stat.isFile());
    bytes += stat.blocks * 512;
    if (stat.isDirectory()) bytes += await allocated(file);
  }
  return bytes;
}
async function sample() {
  const fds = (await readdir('/proc/self/fd')).length;
  const rss = process.memoryUsage.rss();
  const disk = await allocated(home);
  const archives = (await readdir(sqlite + '-archive')).length;
  assert.deepEqual((await settlementHealth(home)).forks, []);
  assert.deepEqual(await readdir(sqlite + '-forks'), []);
  console.log(JSON.stringify({ archives, fds, rss, disk }));
  return { fds, rss, disk };
}
async function cycle(sessionId, mode) {
  const options = { sqlite, sessionId, owner: 42, env: { HIVE_MIND_CODEX_SQLITE_MODE: 'changes' } };
  const work = await prepareTaskDatabases(options);
  const { data, store } = await privateAttempt(sqlite, sessionId, 42);
  await writeFile(join(data, 'sessions', 'test'), sessionId);
  const name = 'state_5.sqlite';
  const db = new DatabaseSync(join(work, name));
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE events(id INTEGER PRIMARY KEY,value TEXT)');
    db.prepare('INSERT INTO events VALUES (1,?)').run(sessionId);
    if (mode === 'retained') {
      assert.ok(await mergeTaskDatabases({ ...options, retain: true }));
      db.prepare('INSERT INTO events VALUES (2,?)').run(sessionId);
    }
    if (mode === 'failed') await assert.rejects(mergeTaskDatabases({ ...options, owner: 43 }), { code: 'UNSAFE_STORAGE' });
    if (mode === 'cancelled') await assert.rejects(mergeTaskDatabases({ ...options, signal: globalThis.AbortSignal.abort() }), { code: 'ECANCELED', category: 'cancelled' });
    if (mode === 'interrupted') {
      let checks = 0;
      await assert.rejects(mergeTaskDatabases({ ...options, verifyWriter: async () => ++checks === 1 }), /ownership changed before final cleanup/);
      assert.equal(checks, 2);
    }
    assert.equal(await confirmedRemoval(sqlite, sessionId), false);
    const { forks } = await settlementHealth(home, new Set([sessionId]));
    assert.equal(forks.length, 1);
    assert.ok(forks[0].storage.wal > 0);
  } finally {
    db.close();
  }
  assert.ok(await mergeTaskDatabases(options));
  const history = new DatabaseSync(join(store, name), { readOnly: true });
  try {
    assert.deepEqual(
      history
        .prepare('SELECT value FROM events ORDER BY id')
        .all()
        .map(row => row.value),
      Array(mode === 'retained' ? 2 : 1).fill(sessionId)
    );
    assert.equal(history.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    history.close();
  }
  assert.ok(await confirmedRemoval(sqlite, sessionId, undefined, 42));
}
try {
  await mkdir(sqlite, { recursive: true });
  let baseline;
  for (let i = 0; i < 4; i++) {
    for (const mode of ['normal', 'retained', 'failed', 'cancelled', 'interrupted']) await cycle(mode + '-' + i, mode);
    const current = await sample();
    baseline ??= current;
    assert.ok(current.fds <= baseline.fds + 1);
    assert.ok(current.rss <= baseline.rss + 64 * 2 ** 20);
    assert.ok(current.disk <= baseline.disk + i * 2 ** 20);
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
