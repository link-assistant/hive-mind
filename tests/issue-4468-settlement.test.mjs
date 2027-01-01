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
  const result = await reconcile(['--apply', sessionId], options);
  assert.deepEqual(result.absentAfter, [sessionId]);
  assert.equal(result.applied, true);
  assert.deepEqual(result.verified, [sessionId]);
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
  assert.equal(result.applied, false);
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

test('a confirmed unchanged merge cannot starve recovery by invalidating every fresh sample', async t => {
  const { homeDir } = await setup(t);
  const { saveState, barrier } = await import('../src/pressure/state.mjs');
  const { policy, GB } = await import('../src/pressure/policy.mjs');
  const previous = process.env.HIVE_MIND_STATE_DIR;
  process.env.HIVE_MIND_STATE_DIR = join(homeDir, 'bot');
  t.after(() => {
    if (previous === undefined) delete process.env.HIVE_MIND_STATE_DIR;
    else process.env.HIVE_MIND_STATE_DIR = previous;
  });
  async function sample() {
    const at = Date.now();
    await saveState('current', { at, ready: true, stable: true, config: policy(), reports: [{ at, kind: 'disk', free: 50 * GB, peak: 0, rate: 0 }] });
  }
  await sample();
  const merge = () => finishCodexTask({ homeDir, sessionId, retain: true });
  assert.equal(await merge(), true);
  assert.match(await barrier({ recovery: true }), /after the last allocation/);
  await new Promise(resolve => setTimeout(resolve, 5));
  await sample();
  assert.equal(await merge(), true);
  assert.equal(await barrier({ recovery: true }), null);
});

test('unconfirmed or quarantined history blocks recovery and respects settlement backoff', async t => {
  const { homeDir, work } = await setup(t);
  const { prepareCodexForkCompletionCleanup } = await import('../src/lib/sessions/monitor/codex-sqlite-cleanup.mjs');
  const sessionInfo = { tool: 'codex', terminalObservation: { exitCode: 137 } };
  let checks = 0;
  const runner = { inspectDockerContainerState: async () => (++checks === 2 ? 'running' : 'exited'), listRunningDockerNames: async () => [] };
  const prepare = () => prepareCodexForkCompletionCleanup({ sessionInfo, homeDir, runner, action: { applies: true, containerName: sessionId } });
  assert.equal(await prepare(), false);
  const receipt = join(work, '..', '.settlement.json');
  const failed = await readFile(receipt, 'utf8');
  assert.equal(await prepare(), false);
  assert.equal(await readFile(receipt, 'utf8'), failed);
  await rm(receipt);
  await mkdir(join(work, '.quarantine-test'));
  assert.equal(await prepare(), false);
  assert.equal(sessionInfo.terminalObservation.database, 'quarantined');
});

test('a missing fork without a matching settlement receipt is not proof of success', async t => {
  const { homeDir, work } = await setup(t);
  const result = await reconcile(['--apply', sessionId], {
    homeDir,
    runnerProvider: async () => {
      await rm(join(work, '..'), { recursive: true });
      return {};
    },
  });
  assert.deepEqual(result.absentAfter, [sessionId]);
  assert.equal(result.applied, false);
  assert.deepEqual(result.unverified, [sessionId]);
});

test('partial forks remain visible for operator review', async t => {
  const { homeDir, work } = await setup(t);
  await rm(work, { recursive: true });
  const dry = await reconcile(['--dry-run', sessionId], { homeDir });
  assert.deepEqual(dry.missing, []);
  assert.equal(dry.before[0].status, 'unreadable');
});

test('retained merge allows only its exact stopped generation, never a live alias or a replacement', async () => {
  const owner = { containerId: id, name: sessionId, execution: 'original', state: 'exited' };
  const alias = 'b'.repeat(64);
  const work = '/shared/.hive-mind-sqlite-forks/legacy/work';
  const own = [id, [work, null], '/legacy', 'original', 'exited'];
  const inspect =
    (...rows) =>
    async ([command]) =>
      command === 'ps' ? rows.map(row => row[0]).join('\n') : rows.map(row => JSON.stringify(row)).join('\n');
  assert.equal(await forkUnused(sessionId, inspect(own), owner), true);
  for (const row of [
    [alias, [work, null], '/legacy', 'original', 'exited'],
    [id, [work, null], '/legacy', 'other', 'exited'],
    [id, [work, null], '/legacy', 'original', 'running'],
  ])
    assert.equal(await forkUnused(sessionId, inspect(row), owner), false);
  assert.equal(await forkUnused(sessionId, inspect(own, [alias, [work, null], '/other', 'other', 'running']), owner), false);
  assert.equal(await forkUnused(sessionId, inspect(own), undefined), false);
});

test('one reconciliation covers 13 independent markerless histories across batches without losing shared rows', { timeout: 30000 }, async t => {
  const homeDir = await mkdtemp(join(tmpdir(), 'legacy-batch-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const { sqlite } = codexStatePaths(homeDir);
  await mkdir(sqlite, { recursive: true });
  const filename = 'facts_1.sqlite';
  const initial = new DatabaseSync(join(sqlite, filename));
  initial.exec("CREATE TABLE facts(id TEXT PRIMARY KEY); INSERT INTO facts VALUES('shared')");
  initial.close();
  const owners = new Map();
  for (let n = 1; n <= 13; n++) {
    const name = 'legacy-' + n;
    owners.set(name, n.toString(16).padStart(64, '0'));
    const work = await prepareTaskDatabases({ sessionId: name, sqlite });
    const fork = new DatabaseSync(join(work, filename));
    fork.exec('PRAGMA journal_mode=WAL');
    fork.prepare('INSERT INTO facts VALUES(?)').run(name);
    fork.close();
  }
  const options = {
    homeDir,
    runnerProvider: async () => ({
      querySessionStatus: async name => ({ exists: true, uuid: 'exec-' + name, sessionName: name, status: name === 'legacy-13' ? 'killed' : Number(name.slice(7)) <= 8 ? 'failed' : 'executed', isolation: 'docker', processIds: { containerId: owners.get(name) } }),
      inspectDockerContainerState: async target => (owners.has(target) || Array.from(owners.values()).includes(target) ? 'removed' : 'unknown'),
      listRunningDockerNames: async () => [],
      forkUnused: async name => owners.has(name),
    }),
  };
  const dry = await reconcile(['--dry-run', '--all'], options);
  assert.equal(dry.before.length, 13);
  assert.ok(dry.before.every(entry => entry.status === 'unconfirmed' && entry.bytes > 0 && entry.ageMs >= 0));
  const result = await reconcile(['--apply', '--all'], options);
  assert.deepEqual(result.unverified, []);
  assert.deepEqual(new Set(result.verified), new Set(owners.keys()));
  assert.deepEqual(result.after, []);
  assert.deepEqual((await reconcile(['--apply', '--all'], options)).before, []);
  const final = new DatabaseSync(join(sqlite, filename), { readOnly: true });
  t.after(() => final.close());
  assert.deepEqual(
    final
      .prepare('SELECT id FROM facts ORDER BY id')
      .all()
      .map(row => row.id),
    ['shared', ...owners.keys()].sort()
  );
});

test('retry early only when a measured capacity or history lock obstruction clears', { timeout: 10000 }, async t => {
  const { readSettlement, settle, settlementDue } = await import('../src/codex-state/settlement.mjs');
  const { withCodexStorage } = await import('../src/codex-state/storage-lock.mjs');
  const { saveState } = await import('../src/pressure/state.mjs');
  const { sqlite, work, homeDir } = await setup(t);
  const root = join(work, '..');
  const previous = process.env.HIVE_MIND_STATE_DIR;
  process.env.HIVE_MIND_STATE_DIR = join(homeDir, 'state');
  t.after(() => {
    if (previous === undefined) delete process.env.HIVE_MIND_STATE_DIR;
    else process.env.HIVE_MIND_STATE_DIR = previous;
  });
  async function fail(fields) {
    await assert.rejects(
      settle(root, sessionId, 'docker', async () => {
        throw Object.assign(new Error('fixture'), fields);
      })
    );
    return readSettlement(root);
  }
  const capacity = await fail({ code: 'EAGAIN', capacity: true });
  const due = record => settlementDue(root, record, record.startedAt + 6000);
  await saveState('operator', { hold: true });
  assert.equal(await due(capacity), false);
  await saveState('operator', { hold: false });
  assert.equal(await settlementDue(root, capacity, capacity.startedAt + 100), false);
  assert.equal(await due(capacity), true);
  const lock = await fail({ code: 'ETIMEDOUT', category: 'contention', lock: 'history.lock' });
  await withCodexStorage(sqlite, async () => assert.equal(await due(lock), false));
  assert.equal(await due(lock), true);
  assert.equal(await due(await fail({ code: 'ENOSPC' })), false);
  assert.equal(await due(await fail({ code: 'EIO' })), false);
});
