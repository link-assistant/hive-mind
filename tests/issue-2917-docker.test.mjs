/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';
import { getIsolationSessionState } from '../src/lib/sessions/monitor/isolation-state.mjs';
const root = '11334455-aaaa-4bbb-8ccc-123456789abc';
const uuid = '11334455-aaaa-4bbb-8ccc-123456789def';
const tool = 'codex';
const task = { sessionName: root, executionUuid: uuid, tool, isolationBackend: 'docker', source: 'docker', untracked: true };
const ok = { ok: true, reasons: [], oneAtATime: false };
function queueWith(dockerInventory) {
  const queue = new SolveQueue({ autoStart: false, dockerInventory, getRunningSessionItems: async () => [], getRunningProcesses: async () => ({ count: 0 }) });
  queue.checkSystemResources = async () => ok;
  queue.checkApiLimits = async () => ({ ...ok, oneAtATime: true });
  return queue;
}
test('daemon work counts on /limits and blocks one-at-a-time dispatch', async () => {
  const queue = queueWith(async () => ({ items: [task] }));
  assert.equal((await queue.getExternalProcessingSnapshot()).byTool.codex, 1);
  assert.match(await queue.formatStatus(), /codex .*processing: 1.*Docker: 1.*untracked: 1/);
  queue.enqueue({ tool, url: 'https://github.com/a/b/issues/2' });
  assert.equal((await queue.findStartableItems()).length, 0);
});
test('a stale launcher exit and footer cannot override a live resumed container', async () => {
  const runner = { inspectDockerContainerState: async id => (id === 'b'.repeat(64) ? 'running' : 'exited'), isExecutingSessionStatus: () => false, isTerminalSessionStatus: () => true };
  const info = { sessionId: root, isolationBackend: 'docker', observedContainerId: 'b'.repeat(64) };
  const state = await getIsolationSessionState(root, info, { runnerProvider: async () => runner, statusProvider: async () => ({ exists: true, status: 'executed', exitCode: 137, dockerState: 'exited', logPath: '/old' }), exitFromLog: async () => ({ finished: true, exitCode: 137 }) });
  assert.equal(state.running, true);
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionStore } from '../src/lib/sessions/store.mjs';
import { createDockerInventory } from '../src/lib/sessions/monitor/docker-work.mjs';
import { parseSessionListOutput } from '../src/lib/docker/isolation/parsers.mjs';

const row = { root, name: root + '-resume-2', state: 'running', uuid, tool, id: 'a'.repeat(64) };
test('restart rejoins an externally resumed task to the original route once and persists the new container', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'docker-orphan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createSessionStore({ dir });
  store.persist(root, { ...task, sessionId: root, chatId: 5, messageThreadId: 6, url: 'https://github.com/a/b/issues/1', completionStatus: 'failed', completionNotifiedAt: Date.now(), logPath: '/previous' });
  store.remove(root, { status: 'failed' });
  await store.flush();
  const activeSessions = new Map();
  let calls = 0;
  const inventory = createDockerInventory({
    runner: { listDockerWork: async () => [row] },
    eventsPath: store.eventsPath,
    activeSessions,
    trackSession: (name, info) => {
      calls++;
      activeSessions.set(name, info);
      store.persist(name, info);
    },
  });
  await Promise.all([inventory(), inventory()]);
  const q = queueWith(inventory);
  q.getRunningSessionItemsFn = async () => [task];
  const snapshot = await q.getExternalProcessingSnapshot();
  assert.equal(snapshot.isolatedTotal, 1);
  assert.equal(snapshot.total, 1);
  assert.equal(snapshot.items[0].untracked, false);
  assert.equal(calls, 1);
  const [{ sessionInfo: info }] = await store.load();
  assert.equal(info.observedContainerId, row.id);
  assert.equal(info.chatId, 5);
  assert.equal(info.messageThreadId, 6);
  assert.equal(info.completionNotifiedAt, undefined);
  assert.equal(info.logPath, undefined);
});
test('legacy docker names use session history even when the recorded command has exited', async () => {
  const records = parseSessionListOutput(JSON.stringify([{ uuid, status: 'executed', options: { isolated: 'docker', sessionName: 'another', sessionNameHistory: [root] }, command: 'solve --tool codex' }]));
  const inventory = createDockerInventory({ runner: { listDockerWork: async () => [{ id: row.id, name: row.name, state: row.state }], listIsolationSessions: async () => records }, activeSessions: new Map() });
  const { items } = await inventory();
  assert.equal(items[0].tool, tool);
  assert.equal(items[0].untracked, true);
});
test('never route by conflicting identity or let a failed daemon probe grant admission', async () => {
  const inventory = createDockerInventory({ runner: { listDockerWork: async () => [row] }, activeSessions: new Map(), eventsPath: 'audit', readReceipts: async () => new Map([[root, { ...task, chatId: 10, url: 'a', sessionId: root, executionUuid: root }]]) });
  assert.equal((await inventory()).items[0].untracked, true);
  const queue = queueWith(
    createDockerInventory({
      runner: {
        listDockerWork: async () => {
          throw new Error('offline');
        },
      },
      activeSessions: new Map(),
    })
  );
  assert.equal((await queue.canStartCommand({ tool })).canStart, false);
  assert.match(await queue.formatStatus(), /daemon/);
});
test('adopted completion uses the immutable resumed container exit, never the previous failure', async () => {
  const runner = { inspectDockerContainerState: async () => 'exited', readGatedExit: async id => (id === row.id ? { code: 0, finished: 1000 } : null) };
  const info = { sessionId: root, isolationBackend: 'docker', adoptedDocker: true, observedContainerId: row.id };
  const state = await getIsolationSessionState(root, info, { runnerProvider: async () => runner, statusProvider: async () => ({ status: 'executed', exitCode: 137, logPath: '/old' }) });
  assert.equal(state.running, false);
  assert.equal(state.exitCode, 0);
  assert.equal(state.statusResult.logPath, undefined);
});
