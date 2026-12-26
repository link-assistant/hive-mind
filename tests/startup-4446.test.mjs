/** @hive-mind-test-suite default */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startupClock, preparationFailure } from '../src/lib/docker/isolation/start-gate.mjs';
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
