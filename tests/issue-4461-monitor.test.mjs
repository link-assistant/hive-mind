/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addSessionCompletionListener, getTrackedSessionInfo, monitorSessions, resetSessionMonitorForTests, setSessionStore, trackSession } from '../src/lib/sessions/monitor/index.mjs';
import { serializeSessionInfo, deserializeSessionInfo } from '../src/lib/sessions/store.mjs';

const done = () => ({ isolationBackend: 'docker', tool: 'claude', sessionId: 'b', executionUuid: 'execution-1', launchAttempt: 1, completionNotifiedAt: '2026-12-27T00:00:00.000Z', completionExitCode: 137, completionStatus: 'failed' });
const monitor = (bot, options = {}) => monitorSessions(bot, false, { isolationRunner: { inspectDockerContainerState: async () => 'removed' }, ...options });
function listen(t) {
  resetSessionMonitorForTests();
  const deliveries = [];
  const remove = addSessionCompletionListener(event => deliveries.push(event.sessionName));
  t.after(() => {
    remove();
    resetSessionMonitorForTests();
  });
  return deliveries;
}

test('overlapping polls cannot process old entries or finalize their successors', { timeout: 10000 }, async t => {
  const deliveries = listen(t);
  const entered = Promise.withResolvers(),
    wait = Promise.withResolvers();
  trackSession('a', { ...done(), sessionId: 'a', completionDelivery: 'waiting' });
  trackSession('b', done());
  const bot = {
    telegram: {
      deliverCompletion: async () => {
        entered.resolve();
        await wait.promise;
        return { pending: 'waiting' };
      },
    },
  };
  const earlier = monitor(bot);
  await entered.promise;
  await monitor(bot, { onlySession: 'b' });
  const replacement = { sessionId: 'b', executionUuid: 'execution-2', launchOwned: true };
  trackSession('b', replacement);
  wait.resolve();
  await earlier;
  assert.equal(getTrackedSessionInfo('b'), replacement);
  assert.deepEqual(deliveries, ['b']);
});

test('completion survives snapshot restore and a changed delivery time, but permits the next attempt', async t => {
  const deliveries = listen(t);
  const previous = done();
  trackSession('b', previous);
  await monitor({});
  const again = deserializeSessionInfo(serializeSessionInfo(previous));
  again.completionNotifiedAt = '2026-12-28T00:00:00.000Z';
  trackSession('b', again);
  await monitor({});
  assert.deepEqual(deliveries, ['b']);
  trackSession('b', { ...again, launchAttempt: 2 });
  await monitor({});
  assert.deepEqual(deliveries, ['b', 'b']);
});

import { getSessionStats, getRunningSessionItems, getRunningTrackedIsolationSessions, getActiveSessionCount, hasActiveSessionForUrl, hasActiveSessionForUrlAsync } from '../src/lib/sessions/monitor/index.mjs';
import { snapshotTasks } from '../src/lib/telegram/state/instance-state.mjs';
test('reported gate timeouts remain available for cleanup but hold no running slots', async t => {
  listen(t);
  const url = 'https://github.com/example/repo/issues/1';
  for (let i = 0; i < 5; i++) trackSession('work-' + i, { isolationBackend: 'docker', sessionId: 'work-' + i, tool: 'codex' });
  const finished = { ...done(), url, completionExitCode: 124, completionStatus: null };
  trackSession('timeout', finished);
  trackSession('delivery', { ...finished, sessionId: 'c', completionNotifiedAt: null, completionDelivery: 'ready' });
  assert.equal(getActiveSessionCount(), 5);
  assert.equal(getSessionStats().executing, 5);
  assert.equal(getSessionStats().total, 7);
  assert.equal(hasActiveSessionForUrl(url).isActive, false);
  assert.equal((await hasActiveSessionForUrlAsync(url)).isActive, false);
  const options = { statusProvider: async () => ({ exists: true, status: 'executing', exitCode: null }), backendAlive: async () => true };
  assert.equal((await getRunningSessionItems(false, options)).length, 5);
  assert.equal((await getRunningTrackedIsolationSessions(false, options)).count, 5);
  assert.equal(snapshotTasks({ sessions: [{ sessionName: 'timeout', sessionInfo: finished }] }).timeout.status, 'cleanup');
  trackSession('timeout', { ...finished, explicitResumePending: { resumeCount: 1 } });
  assert.equal(getActiveSessionCount(), 6);
});

test('a waiting completion does not delay an unrelated completion until the next poll', { timeout: 10000 }, async t => {
  const deliveries = listen(t);
  const entered = Promise.withResolvers(),
    wait = Promise.withResolvers();
  trackSession('slow', { ...done(), sessionId: 'slow', completionDelivery: 'waiting' });
  trackSession('ready', done());
  const tick = monitor({
    telegram: {
      deliverCompletion: async () => {
        entered.resolve();
        await wait.promise;
        return { pending: 'waiting' };
      },
    },
  });
  await entered.promise;
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(deliveries, ['ready']);
  } finally {
    wait.resolve();
    await tick;
  }
});

test('retry a failed snapshot removal before notifying listeners and forgetting the session', async t => {
  const deliveries = listen(t);
  let attempts = 0;
  setSessionStore({
    persist() {},
    async remove() {
      return ++attempts > 1;
    },
  });
  trackSession('worker', done());
  await monitor({});
  assert.deepEqual(deliveries, []);
  assert.ok(getTrackedSessionInfo('worker'));
  await monitor({});
  await monitor({});
  assert.deepEqual(deliveries, ['worker']);
  assert.equal(attempts, 2);
});

test('a late removal receipt cannot complete a replacement launch', { timeout: 10000 }, async t => {
  const deliveries = listen(t);
  const entered = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  setSessionStore({
    persist() {},
    remove() {
      entered.resolve();
      return receipt.promise;
    },
  });
  trackSession('worker', done());
  const finishing = monitor({});
  await entered.promise;
  trackSession('worker', { ...done(), launchAttempt: 2 });
  receipt.resolve(true);
  await finishing;
  assert.deepEqual(deliveries, []);
  assert.equal(getTrackedSessionInfo('worker').launchAttempt, 2);
  await monitor({});
  assert.deepEqual(deliveries, ['worker']);
});
