/** @hive-mind-test-suite default */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startupClock, preparationFailure } from '../src/lib/docker/isolation/start-gate.mjs';
import { launchRetryReason } from '../src/lib/queue/launch-retry.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';
import { queueItemToTask, restoreQueuedTasks } from '../src/lib/telegram/state/instance-state.mjs';

test('delayed detached launch and slow copy share the gate deadline', () => {
  let time = 0;
  const mark = startupClock({ now: () => time });
  time = 120000;
  assert.equal(mark('detached-return'), false);
  time += 30000;
  assert.equal(mark('copy'), false);
  time = 270000;
  assert.equal(mark('release'), true);
  assert.equal(preparationFailure('history', { code: 'EACCES' }, true).retryable, false);
  assert.equal(preparationFailure('copy', { code: 'EBUSY' }, false).retryable, false);
  assert.equal(preparationFailure('copy', { code: 'sensitive data' }, true).code, 'UNKNOWN');
});

for (const success of [true, false])
  test('pre-launch failures preserve identity across restart and stop at six attempts, success=' + success, async () => {
    let calls = 0;
    const make = () => new SolveQueue({ autoStart: false, executeCallback: async () => (++calls === 6 && success ? { success: true, sessionId: 'only-worker' } : { success: false, error: 'Storage unavailable', preparation: preparationFailure('history', { code: 'EBUSY' }, true) }) });
    let q = make();
    const { id } = q.enqueue({ url: 'https://github.com/a/b', args: ['--test'], tool: 'codex' });
    for (let i = 0; i < 6; i++) {
      const item = q.queues.codex.shift();
      assert.equal(item.id, id);
      item.nextAttemptAt = 0;
      item.setStarting();
      await Promise.all([q.executeItem(item), q.executeItem(item)]);
      if (i === 1) {
        const tasks = { [id]: queueItemToTask(item) };
        q = make();
        await restoreQueuedTasks({ tasks, queue: q, isUrlActive: async () => false });
        assert.equal(q.queues.codex[0].nextAttemptAt, item.nextAttemptAt);
        assert.deepEqual(await q.findStartableItems(), []);
      }
    }
    assert.equal(calls, 6);
    assert.equal(q.queues.codex.length, 0);
    assert.equal(q.completed.length, Number(success));
    assert.equal(q.failed.length, Number(!success));
  });

test('a retry stays attached to its task when other items have different wait reasons', async () => {
  const q = new SolveQueue({ autoStart: false });
  q.getExternalProcessingSnapshot = async () => ({ items: [] });
  const retry = q.enqueue({ url: 'https://github.com/a/b', args: [], tool: 'codex' });
  retry.nextAttemptAt = Date.now() + 60000;
  retry.launchHistory = ['copy (EIO)', 'sqlite-fork (SQLITE_BUSY)'];
  retry.setWaiting('sqlite-fork (SQLITE_BUSY). Retry 2/5 at ' + new Date(retry.nextAttemptAt).toISOString());
  q.enqueue({ url: 'https://github.com/a/c', args: [], tool: 'codex' }).setWaiting('Quota unavailable');
  const saved = queueItemToTask(retry);
  assert.equal(launchRetryReason(saved), retry.waitingReason);
  assert.equal(launchRetryReason(saved, retry.nextAttemptAt), undefined);
  assert.equal(launchRetryReason({ ...saved, launchHistory: ['private/path (EIO)'] }), undefined);
  const status = await q.formatDetailedStatus();
  assert.ok(status.includes(retry.waitingReason.replace('_', '\\_')), status);
  assert.equal(status.split('Retry 2/5').length, 2);
});

test('cancelling during backoff invalidates even a stale dispatcher reference', async () => {
  let attempts = 0;
  const q = new SolveQueue({
    autoStart: false,
    executeCallback: async () => {
      attempts++;
      return { success: false, error: 'Interrupted copy', preparation: preparationFailure('git-config', { code: 'EIO' }, true) };
    },
  });
  q.enqueue({ url: 'https://github.com/a/b', args: [], tool: 'codex' });
  const item = q.queues.codex.shift();
  item.setStarting();
  await q.executeItem(item);
  assert.equal(q.cancel(item.id), true);
  item.nextAttemptAt = 0;
  await q.executeItem(item);
  assert.equal(attempts, 1);
});

test('a missing release blocks the task, a failed configuration never attempts release', async () => {
  const { finalizeDockerContainerStartGate } = await import('../src/lib/docker/isolation/index.mjs');
  for (const startupError of ['copy error', null]) {
    const calls = [];
    const result = await finalizeDockerContainerStartGate('test', {
      startupError,
      requireRelease: true,
      releaseGate: async () => {
        calls.push('release');
        return false;
      },
      removeContainer: async () => {
        calls.push('remove');
        return { success: true };
      },
    });
    assert.deepEqual(calls, startupError ? ['remove'] : ['release', 'remove']);
    assert.equal(result.removed, true);
    assert.equal(result.released, false);
  }
});

test('backoff and local inference do not block or reject independent work on the same host', async () => {
  const q = new SolveQueue({ autoStart: false });
  const add = (id, args = []) => q.enqueue({ url: 'https://github.com/a/b/issues/' + id, args, tool: 'codex' });
  const deferred = add(1);
  deferred.nextAttemptAt = Date.now() + 60000;
  deferred.setWaiting('Retry 1/5');
  const hosted = add(2);
  const local = add(3, ['--model', 'formalai/formal-ai']);
  q.canStartCommand = async ({ args }) => (args.length ? { canStart: true } : { rejected: true, rejectReason: 'hosted quota' });
  const candidates = await q.findStartableItems();
  assert.deepEqual(
    candidates.map(x => x.item.id),
    [local.id]
  );
  assert.deepEqual(
    q.failed.map(x => x.id),
    [hosted.id]
  );
  await q.updateAllWaitingItems();
  assert.equal(deferred.waitingReason, 'Retry 1/5');
  assert.ok(q.queues.codex.includes(deferred));
});

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prepareDockerIsolationHostPaths } from '../src/lib/docker/isolation/mounts.mjs';
import { codexStatePaths } from '../src/codex-state/shared.mjs';
import { forkPaths } from '../src/codex-state/forks.mjs';
import { joinHistory } from '../src/hive-manager/task/health.mjs';

test('an exclusive SQLite writer blocks Codex preparation without losing history or the retry reason', { timeout: 15000 }, async t => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-4446-history-'));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  const options = { homeDir, tool: 'codex', sessionId: 'attempt', env: {} };
  const { sqlite } = codexStatePaths(homeDir);
  const { root, work } = forkPaths(sqlite, options.sessionId);
  await fs.mkdir(sqlite, { recursive: true, mode: 0o700 });
  const file = 'thread_history_1.sqlite';
  const writer = new DatabaseSync(path.join(sqlite, file));
  try {
    writer.exec('CREATE TABLE history(id INTEGER); INSERT INTO history VALUES(7); BEGIN EXCLUSIVE');
    await assert.rejects(prepareDockerIsolationHostPaths(options), error => {
      assert.equal(error.preparationStage, 'sqlite-fork');
      assert.equal(error.errcode, 5);
      const failure = preparationFailure(error.preparationStage, error, true);
      assert.deepEqual(failure, { stage: 'sqlite-fork', code: 'SQLITE_BUSY', retryable: true, cleanup: 'verified' });
      assert.equal(preparationFailure(error.preparationStage, error, false).retryable, false);
      const [row] = joinHistory([], [{ sessionName: 'attempt', reason: `Stage ${failure.stage} (${failure.code}), cleanup verified, retryable true.` }]);
      assert.equal(row.code, 'SQLITE_BUSY');
      assert.equal(row.retryable, 'true');
      return true;
    });
    await assert.rejects(fs.stat(root), { code: 'ENOENT' });
    assert.equal(writer.prepare('SELECT id FROM history').get().id, 7);
  } finally {
    writer.close();
  }
  const prepared = await prepareDockerIsolationHostPaths(options);
  const copy = new DatabaseSync(path.join(work, file), { readOnly: true });
  try {
    assert.equal(copy.prepare('SELECT id FROM history').get().id, 7);
  } finally {
    copy.close();
    await prepared.discardUnlaunchedFork();
  }
  await assert.rejects(fs.stat(root), { code: 'ENOENT' });
});

test('retry only confirmed contention and alias churn, never arbitrary invalid storage', () => {
  assert.equal(preparationFailure('sqlite-fork', { code: 'ERR_SQLITE_ERROR', errcode: 262 }, true).code, 'SQLITE_LOCKED');
  for (const errcode of [8, 11, 13, 14, 26]) assert.equal(preparationFailure('sqlite-fork', { code: 'ERR_SQLITE_ERROR', errcode }, true).retryable, false);
  assert.equal(preparationFailure('operator-auth', { code: 'EINVAL', syscall: 'readlink' }, true).retryable, true);
  assert.equal(preparationFailure('operator-auth', { code: 'EINVAL', syscall: 'open' }, true).retryable, false);
  assert.equal(preparationFailure('operator-auth', { code: 'EINVAL', syscall: 'readlink' }, false).retryable, false);
  assert.equal(preparationFailure('history', { code: 'EINVAL', syscall: 'readlink' }, true).retryable, false);
});

test('an unconfirmed directory cleanup blocks retries but still visits the other directories', async () => {
  const { cleanupPreparedDockerHostPaths } = await import('../src/lib/docker/isolation/mounts.mjs');
  const visited = [];
  const fs = {
    promises: {
      async rmdir(dir) {
        visited.push(dir);
        if (dir !== 'empty') throw Object.assign(new Error(), { code: dir });
      },
    },
  };
  assert.equal(await cleanupPreparedDockerHostPaths(['empty', 'ENOENT', 'ENOTEMPTY'], fs), true);
  assert.equal(await cleanupPreparedDockerHostPaths(['empty', 'EIO'], fs), false);
  assert.deepEqual(visited, ['ENOTEMPTY', 'ENOENT', 'empty', 'EIO', 'empty']);
});

test('failed fork disposal still releases both sidecars and preserves the original failure', async () => {
  const { cleanupFailedLaunch } = await import('../src/lib/docker/isolation/launch-cleanup.mjs');
  const calls = [];
  const resources = {
    router: { tokenId: 'one' },
    sidecar: {},
    sessionId: 's',
    releaseRouter: async ({ expectedTokenId }) => {
      calls.push(expectedTokenId);
      return { revoked: true };
    },
    releaseFormal: async () => {
      calls.push('formal');
      return { leaseCount: 1 };
    },
  };
  const cleaned = await cleanupFailedLaunch({
    ...resources,
    prepared: {
      async discardUnlaunchedFork() {
        throw new Error('private');
      },
    },
  });
  assert.deepEqual(calls, ['one', 'formal']);
  assert.deepEqual(preparationFailure('solve-lock', { code: 'EBUSY' }, cleaned), { stage: 'solve-lock', code: 'EBUSY', cleanup: 'unconfirmed', retryable: false });
  assert.equal(await cleanupFailedLaunch(resources), true);
  assert.equal(await cleanupFailedLaunch({ ...resources, releaseRouter: async () => ({ revoked: false }) }), false);
  assert.equal(await cleanupFailedLaunch({ ...resources, releaseFormal: async () => null }), false);
});

test('incomplete SQLite fork cleanup preserves the copy error and blocks retry', async t => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-4446-copy-'));
  const { sqlite } = codexStatePaths(homeDir);
  const { root, work } = forkPaths(sqlite, 'attempt');
  const copy = fs.copyFile;
  const remove = fs.rm;
  t.after(() => remove(homeDir, { recursive: true, force: true }));
  await fs.mkdir(sqlite, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(sqlite, 'thread_history_1.sqlite'));
  db.exec('CREATE TABLE history(id INTEGER)');
  db.close();
  t.mock.method(fs, 'copyFile', async (from, to, ...args) => {
    if (path.dirname(to) === work) throw Object.assign(new Error('copy failed'), { code: 'EBUSY' });
    return copy(from, to, ...args);
  });
  t.mock.method(fs, 'rm', async (target, opts) => {
    if (target === root) throw Object.assign(new Error('remove failed'), { code: 'EPERM' });
    return remove(target, opts);
  });
  await assert.rejects(prepareDockerIsolationHostPaths({ tool: 'codex', homeDir, sessionId: 'attempt', env: {} }), error => {
    assert.equal(error.code, 'EBUSY');
    assert.equal(error.cleanupFailed, true);
    assert.deepEqual(preparationFailure(error.preparationStage, error, true), { stage: 'sqlite-fork', code: 'EBUSY', retryable: false, cleanup: 'unconfirmed' });
    return true;
  });
});
