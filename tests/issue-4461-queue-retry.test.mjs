/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { restoreQueuedTasks } from '../src/lib/telegram/state/instance-state.mjs';
import { parseQueueConfig, getStrategy } from '../src/lib/queue/config.mjs';
import { reserveStartSlotForQueue } from '../src/lib/queue/start-reservation.mjs';
import { launchRetryReason } from '../src/lib/queue/launch-retry.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';
import { preparationFailure } from '../src/lib/docker/isolation/start-gate.mjs';

test('a nonfinite or inherited metric cannot silently disable queue admission limits', () => {
  const config = parseQueueConfig('((ram (' + '9'.repeat(400) + '% enqueue)) (__proto__ (50% reject)) (constructor (80% reject)) (cpu (125% enqueue)))');
  assert.equal(config.cpu.value, 1.25);
  assert.equal(Object.getPrototypeOf(config), Object.prototype);
  assert.equal(Object.hasOwn(config, 'ram'), false);
  assert.equal(Object.hasOwn(config, 'constructor'), false);
  assert.equal(getStrategy('constructor'), 'enqueue');
});

test('a rejected probe releases its lock and only boolean approval can reserve a slot', async () => {
  let calls = 0;
  const queue = {
    startReservations: new Map(),
    recordStart: () => 1,
    async canStartCommand() {
      const call = ++calls;
      await Promise.resolve();
      if (call === 1) throw new Error('probe unavailable');
      return { canStart: call === 2 ? 'false' : this.startReservations.size === 0 };
    },
  };
  const [error, malformed, allowed, blocked] = await Promise.allSettled(Array.from({ length: 4 }, () => reserveStartSlotForQueue(queue)));
  assert.match(error.reason.message, /unavailable/);
  assert.equal(malformed.value.canStart, false);
  assert.equal(malformed.value.startReserved, false);
  assert.equal(allowed.value.startReserved, true);
  assert.equal(blocked.value.startReserved, false);
  assert.equal(queue.startReservations.size, 1);
  allowed.value.releaseStartReservation();
  assert.equal(queue.startReservations.size, 0);
});

test('retry projections require a known failure at every step and a numeric deadline', () => {
  const deadline = Date.now() + 60000;
  const valid = ['copy (EIO)', 'sqlite-fork (SQLITE_BUSY)'];
  assert.match(launchRetryReason({ nextAttemptAt: deadline, launchHistory: valid }), /Retry 2\/5/);
  for (const launchHistory of [['secret (EIO)'], ['history (EINVAL)'], ['secret (EIO)', ...valid], ['history (SQLITE_BUSY)']]) assert.equal(launchRetryReason({ nextAttemptAt: deadline, launchHistory }), undefined);
  assert.equal(launchRetryReason({ nextAttemptAt: String(deadline), launchHistory: valid }), undefined);
});

test('an out-of-range SQLite code cannot alias genuine contention', () => {
  const failure = errcode => preparationFailure('sqlite-fork', { code: 'ERR_SQLITE_ERROR', errcode }, true);
  assert.equal(failure(517).retryable, true);
  assert.equal(failure(2 ** 32 + 5).retryable, false);
});

test('a forged preparation record cannot authorize a second dispatch or expose its stage', async () => {
  const ok = { stage: 'history', code: 'EIO', retryable: true, cleanup: 'verified' };
  for (const preparation of [
    { ...ok, stage: 'secret' },
    { ...ok, retryable: 'false' },
    { ...ok, code: 'EINVAL' },
    { ...ok, code: 'EACCES' },
    { ...ok, cleanup: 'unconfirmed' },
  ]) {
    const q = new SolveQueue({ autoStart: false, executeCallback: async () => ({ success: false, error: 'Unavailable', preparation }) });
    try {
      q.enqueue({ url: 'https://github.com/example/repo/issues/1', args: [], tool: 'codex' });
      const item = q.queues.codex.shift();
      item.setStarting();
      await q.executeItem(item);
      assert.equal(q.queues.codex.length, 0);
      assert.equal(q.failed.length, 1);
      assert.doesNotMatch(JSON.stringify([item.launchHistory, item.error, item.waitingReason]), /secret/);
    } finally {
      q.stop();
    }
  }
});

test('invalid backoff data cannot restart a queue launch early or copy a forged waiting reason', async () => {
  const nextAttemptAt = Date.now() + 60000;
  const good = { nextAttemptAt, launchHistory: ['history (EIO)'], waitingReason: 'secret' };
  const queue = new SolveQueue({ autoStart: false });
  try {
    const make = retry => queue.enqueue({ url: 'https://github.com/example/repo/issues/1', args: [], ctx: { intake: { retry, queue: () => {} } } });
    for (const retry of [
      { ...good, nextAttemptAt: 'invalid' },
      { ...good, launchHistory: ['private (EIO)'] },
      { ...good, launchHistory: Array(1) },
    ]) {
      assert.throws(() => make(retry), /retry/i);
      await assert.rejects(restoreQueuedTasks({ queue, tasks: { q: { ...retry, source: 'queue', status: 'waiting', url: 'https://github.com/example/repo/issues/1', args: [] } } }), /retry/i);
    }
    assert.equal(queue.queue.length, 0);
    assert.doesNotMatch(make(good).waitingReason, /secret/);
  } finally {
    queue.stop();
  }
});
