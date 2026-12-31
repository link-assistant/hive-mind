/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { codexStatePaths } from '../src/codex-state/shared.mjs';
import { mergeTaskDatabases, prepareTaskDatabases, finishCodexTask } from '../src/codex-state/forks.mjs';
import { forkUnused } from '../src/codex-state/mounts.mjs';
import { reconcile } from '../src/codex-state/reconcile.mjs';

const id = 'a'.repeat(64);
const sessionId = 'legacy';
async function setup(t) {
  const homeDir = await mkdtemp(join(tmpdir(), 'history-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const { sqlite } = codexStatePaths(homeDir);
  const work = await prepareTaskDatabases({ sessionId, sqlite });
  const db = new DatabaseSync(join(work, 'facts_1.sqlite'));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE facts(id TEXT PRIMARY KEY); INSERT INTO facts VALUES('first')");
  db.close();
  return { sqlite, homeDir, work };
}
test('another stopped container or incomplete enumeration prevents retirement', async () => {
  const inspect =
    source =>
    async ([command]) =>
      command === 'ps' ? id : JSON.stringify([id, [source, null]]);
  assert.equal(await forkUnused(sessionId, inspect('/other/path/.hive-mind-sqlite-forks/legacy/work')), false);
  assert.equal(await forkUnused(sessionId, inspect('/other/path/.hive-mind-sqlite-forks/unrelated/work')), true);
  assert.equal(await forkUnused(sessionId, async () => id), false);
});
test('recheck final ownership after commit, merge late WAL rows once and persist receipt', async t => {
  const { sqlite, work, homeDir } = await setup(t);
  let checks = 0;
  await assert.rejects(mergeTaskDatabases({ sqlite, sessionId, verifyWriter: async () => ++checks === 1 }), /ownership changed/);
  const late = new DatabaseSync(join(work, 'facts_1.sqlite'));
  late.exec("INSERT INTO facts VALUES('late')");
  late.close();
  const runnerProvider = async () => ({ querySessionStatus: async () => ({ exists: true, uuid: 'exec', sessionName: sessionId, status: 'failed', isolation: 'docker', processIds: { containerId: id } }), inspectDockerContainerState: async () => 'removed', listRunningDockerNames: async () => [], forkUnused: async () => true });
  const options = { runnerProvider, homeDir };
  const preview = await reconcile(['--dry-run', sessionId], options);
  assert.equal(preview.applied, false);
  assert.ok(preview.before[0].bytes > 0);
  assert.deepEqual((await reconcile(['--apply', sessionId], options)).absentAfter, [sessionId]);
  await assert.rejects(stat(work), { code: 'ENOENT' });
  assert.deepEqual((await reconcile(['--apply', '--all'], options)).after, []);
  const receipt = JSON.parse(await readFile(join(sqlite, '.maintenance', 'settled', sessionId + '.json'), 'utf8'));
  assert.equal(receipt.outcome, 'merged');
  const shared = new DatabaseSync(join(sqlite, 'facts_1.sqlite'), { readOnly: true });
  t.after(() => shared.close());
  assert.deepEqual(
    shared
      .prepare('SELECT id FROM facts ORDER BY id')
      .all()
      .map(row => row.id),
    ['first', 'late']
  );
});
test('successful return with quarantined history keeps originals for review', async t => {
  const { homeDir, work } = await setup(t);
  await mkdir(join(work, '.quarantine-test'));
  assert.equal(await finishCodexTask({ homeDir, sessionId }), true);
  const result = await reconcile(['--apply', sessionId], { homeDir, runnerProvider: async () => assert.fail('must not retry quarantine') });
  assert.equal(result.after[0].status, 'quarantined');
});

test('a last write during the mount recheck invalidates retirement even if the writer disappeared', async t => {
  const { sqlite, work } = await setup(t);
  let checks = 0;
  const verifyWriter = async () => {
    if (++checks === 2) {
      const late = new DatabaseSync(join(work, 'facts_1.sqlite'));
      late.exec("INSERT INTO facts VALUES('during')");
      late.close();
    }
    return true;
  };
  await assert.rejects(mergeTaskDatabases({ sqlite, sessionId, verifyWriter }), /work changed before final cleanup/);
  assert.equal(await mergeTaskDatabases({ sqlite, sessionId, verifyWriter }), true);
  const shared = new DatabaseSync(join(sqlite, 'facts_1.sqlite'), { readOnly: true });
  t.after(() => shared.close());
  assert.equal(shared.prepare('SELECT count(*) AS n FROM facts').get().n, 2);
});
