/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addSessionCompletionListener, getTrackedSessionInfo, monitorSessions, resetSessionMonitorForTests, trackSession } from '../src/lib/sessions/monitor/index.mjs';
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
