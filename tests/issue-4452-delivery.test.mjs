/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSessionStore } from '../src/lib/sessions/store.mjs';
import { monitorSessions, trackSession, resetSessionMonitorForTests, setSessionLogger, setSessionStore } from '../src/lib/sessions/monitor/index.mjs';
import { reconcileDeliveries } from '../src/lib/sessions/monitor/delivery.mjs';
const target = 'https://github.com/test/repo/pull/91';
test('pending notices survive container removal and restart without replaying work or completion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'notices-'));
  t.after(async () => {
    resetSessionMonitorForTests();
    await rm(dir, { recursive: true, force: true });
  });
  const store = createSessionStore({ dir });
  setSessionStore(store);
  const events = [];
  setSessionLogger({ event: name => events.push(name) });
  const key = 'one';
  const info = { sessionId: key, executionUuid: 'exec', isolationBackend: 'docker', tool: 'claude', completionNotifiedAt: 123, completionRecordedFor: 'exec//123', retainedForResume: true, completionExitCode: 1, stopOutcome: { reason: 'ci_approval_required', nextCheck: Date.now() + 300000 }, messageId: 123, memoryReports: [{ number: 1, observedAt: '2026-12-27T09:19:14Z', interrupted: true, startedAt: '2026-12-27T09:20:00Z' }] };
  trackSession(key, info);
  trackSession(key, info);
  await monitorSessions({}, false, { onlySession: key, isolationRunner: { inspectDockerContainerState: async () => 'removed' } });
  await store.flush();
  assert.deepEqual(
    events.filter(e => ['session_tracked', 'session_completed'].includes(e)),
    ['session_tracked']
  );
  const restart = createSessionStore({ dir });
  assert.deepEqual(await restart.load(), []);
  const messages = [];
  const queued = restart.deliveries;
  const opts = {
    resolveTarget: async () => target,
    stopOptions: () => ({ now: Date.now() + 600000, lookup: async () => ({ mergedAt: '2026-12-27T12:00:00Z' }), edit: async body => messages.push(body), record: () => {} }),
    options: {
      publish: async ({ body }) => {
        messages.push(body);
        return { posted: true, url: target + '#issuecomment-' + messages.length };
      },
    },
    onError: assert.fail,
  };
  await reconcileDeliveries(queued, { ...opts, options: { publish: async () => ({ posted: false, error: 'failed' }) } });
  assert.equal((await queued.load()).length, 1);
  assert.match(messages[0], /PR merged/);
  await Promise.all([reconcileDeliveries(queued, opts), reconcileDeliveries(queued, opts)]);
  await reconcileDeliveries(queued, opts);
  assert.equal(messages.length, 3);
  assert.match(messages[1], /Solution Draft Log/);
  assert.match(messages[2], /AI Work Session Started/);
  assert.deepEqual(await queued.load(), []);
  await restart.flush();
});
