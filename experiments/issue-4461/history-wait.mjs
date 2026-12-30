// A real five-minute holder with small synthetic forks. No production store.
import { performance } from 'node:perf_hooks';
import { setInterval, clearInterval } from 'node:timers';
import console from 'node:console';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareTaskDatabases, mergeTaskDatabases } from '../../src/codex-state/forks.mjs';
import { withCodexStorage } from '../../src/codex-state/storage-lock.mjs';
const root = await mkdtemp(join(tmpdir(), 'history-test-'));
const sqlite = join(root, 'store');
const options = sessionId => ({ sessionId, sqlite, env: {} });
const db = directory => new DatabaseSync(join(directory, 'notes_1.sqlite'));
let ticks = 0;
const timer = setInterval(() => ticks++, 1000);
try {
  await mkdir(sqlite);
  const host = db(sqlite);
  host.exec('CREATE TABLE notes(id INTEGER PRIMARY KEY)');
  host.close();
  for (const id of [1, 2]) {
    const task = db(await prepareTaskDatabases(options('task-' + id)));
    task.exec('INSERT INTO notes VALUES(' + id + ')');
    task.close();
  }
  const ready = Promise.withResolvers();
  const holder = withCodexStorage(sqlite, async () => {
    ready.resolve();
    await delay(305000);
  });
  await Promise.race([ready.promise, holder]);
  const start = performance.now();
  const jobs = [mergeTaskDatabases({ ...options('task-1'), retain: true }), mergeTaskDatabases(options('task-2')), prepareTaskDatabases(options('launch'))];
  const results = await Promise.allSettled([holder, ...jobs]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  assert.ok(performance.now() - start > 300000 && ticks >= 290);
  assert.equal(await mergeTaskDatabases(options('task-1')), true);
  assert.equal(await mergeTaskDatabases(options('launch')), true);
  const check = db(sqlite);
  assert.deepEqual(
    check
      .prepare('SELECT id FROM notes ORDER BY id')
      .all()
      .map(row => row.id),
    [1, 2]
  );
  check.close();
  console.log('Two rows, one launch, cleanup confirmed', { ticks, elapsedMs: Math.round(performance.now() - start) });
} finally {
  clearInterval(timer);
  await rm(root, { recursive: true, force: true });
}
