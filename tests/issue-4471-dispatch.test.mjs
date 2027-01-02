/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchHold, withDispatch, confirmDispatch, reconcileDispatch } from '../src/lib/queue/dispatch.mjs';
import { readState, saveState } from '../src/pressure/state.mjs';
import { prepareCodexForkCompletionCleanup } from '../src/lib/sessions/monitor/codex-sqlite-cleanup.mjs';
import { prepareTaskDatabases, mergeTaskDatabases } from '../src/codex-state/forks.mjs';
import { codexStatePaths } from '../src/codex-state/shared.mjs';
import { reconcile } from '../src/codex-state/reconcile.mjs';
import { snapshotTasks } from '../src/lib/telegram/state/instance-state.mjs';
import { describeInstanceState } from '../src/lib/telegram/state/instance-status.mjs';
import { observeRootOutput } from '../src/lib/telegram/state/root-events.mjs';

async function fixture(t) {
  const homeDir = await mkdtemp(join(tmpdir(), 'dispatch-'));
  const old = process.env.HIVE_MIND_STATE_DIR;
  process.env.HIVE_MIND_STATE_DIR = join(homeDir, 'state');
  t.after(async () => {
    if (old === undefined) delete process.env.HIVE_MIND_STATE_DIR;
    else process.env.HIVE_MIND_STATE_DIR = old;
    await rm(homeDir, { recursive: true, force: true });
  });
  const { sqlite } = codexStatePaths(homeDir);
  await mkdir(sqlite, { recursive: true });
  return { homeDir, sqlite, sessionId: 'test', interval: 300000, measure: async () => ({ bavail: 24 * 2 ** 18, frsize: 4096 }) };
}

test('one of six consumers, 300s from confirmation, uncertain restart and physical reserve', { timeout: 15000 }, async t => {
  const options = await fixture(t);
  const start = async () => {
    await confirmDispatch();
    return { success: true };
  };
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => withDispatch(options, start)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1, results[0].reason?.message);
  const { at } = await readState('dispatch');
  assert.match(await dispatchHold({ ...options, now: at + 299999 }), /minimum/);
  assert.equal(await dispatchHold({ ...options, now: at + 300000 }), undefined);
  await assert.rejects(withDispatch({ ...options, interval: 0, measure: async () => ({ bavail: 19 * 2 ** 18, frsize: 4096, bsize: 1048576 }) }, start), /19.00/);
  await saveState('dispatch', { at, sessionId: 'test', pending: true });
  const id = 'f'.repeat(64),
    info = { executionUuid: 'x', observedContainerId: id };
  await reconcileDispatch('other', info, id);
  await reconcileDispatch('test', info, '0'.repeat(64));
  assert.match(await dispatchHold({ ...options, now: at + 999999 }), /ownership/);
  await reconcileDispatch('test', info, id);
  assert.match(await dispatchHold(options), /minimum/);
});

test('original exit card and durable barrier through retained merge and removal, idempotent operator retry', { timeout: 20000 }, async t => {
  const options = await fixture(t);
  const { homeDir, sessionId, sqlite } = options;
  await prepareTaskDatabases({ sessionId, sqlite, env: {} });
  const action = { applies: true, containerName: sessionId, shouldRemove: true };
  const sessionInfo = { tool: 'codex', messageId: 42, terminalObservation: { exitCode: 0 } };
  let state = 'exited';
  const edits = [];
  const ready = await prepareCodexForkCompletionCleanup({
    sessionInfo,
    homeDir,
    action,
    runner: { inspectDockerContainerState: async () => state, listRunningDockerNames: async () => [] },
    onFinalizing: async text => {
      edits.push(text);
      assert.match(await dispatchHold(options), /settlement/);
    },
  });
  assert.equal(ready, true);
  assert.match(edits[0], /code 0\nMerging codex data\.\.\. 0 bytes .*lock wait/);
  assert.match(edits[0], /Container retained pending history merge/);
  assert.equal(sessionInfo.terminalObservation.database, 'finalizing');
  await assert.rejects(
    withDispatch(options, () => assert.fail()),
    /settlement/
  );
  state = 'removed';
  assert.equal(await action.removeCodexFork(), true);
  assert.equal(sessionInfo.terminalObservation.database, 'settled');
  assert.equal(await dispatchHold(options), undefined);
  assert.equal(await mergeTaskDatabases({ sessionId, sqlite }), false);
  assert.deepEqual((await reconcile(['--apply', sessionId], { homeDir })).verified, [sessionId]);
  await writeFile(join(sqlite, '.maintenance', 'settled', sessionId + '.json'), '{}\n');
  assert.deepEqual((await reconcile([sessionId], { homeDir })).missing, [sessionId]);
  assert.equal(await mergeTaskDatabases({ sessionId, sqlite }), false);
});

test('eight paused attempts and two previously notified cards survive restart without inflating working totals', () => {
  const sessions = Array.from({ length: 10 }, (_, i) => ({ sessionName: 'task' + i, sessionInfo: { sessionId: 'task' + i, chatId: 100, messageId: i + 1, messageThreadId: 2, executionUuid: 'attempt' + i, isolationBackend: 'docker', ...(i < 8 ? { paused: true } : { completionNotifiedAt: new Date().toISOString(), completionExitCode: 0 }) } }));
  const status = () => describeInstanceState({ tasks: JSON.parse(JSON.stringify(snapshotTasks({ sessions }))) });
  assert.equal(status().counts.running, 0);
  assert.equal(status().counts.paused, 8);
  sessions[0].sessionInfo.paused = false;
  assert.equal(status().counts.running, 1);
  assert.equal(status().counts.paused, 7);
  assert.equal(status().tasks[0].messageId, 1);
  sessions[1].sessionInfo.terminalObservation = { database: 'waiting' };
  sessions[2].sessionInfo.terminalObservation = { database: 'finalizing' };
  assert.equal(status().counts.waitingForMerge, 1);
  assert.equal(status().counts.merging, 1);
});

test('unchanged HTTP 400 and eleven repeated getUpdates snapshots yield only one incident', () => {
  const events = [],
    logger = { event: (...event) => events.push(event) };
  observeRootOutput(logger, '[VERBOSE] Telegram Bot API editMessageText unchanged (HTTP 400) (message is not modified)\n' + 'getUpdates HTTP 429 observedAt=1234567890123\n'.repeat(11));
  assert.deepEqual(events, [['transport_warning', { operation: 'getUpdates', reason: '429' }]]);
});

import { barrier, withCapacity } from '../src/pressure/state.mjs';
import { forecast, GB, policy } from '../src/pressure/policy.mjs';

test('eight frozen attempts keep their storage, only one supervised thaw fits below normal recovery', async t => {
  await fixture(t);
  const config = policy();
  const now = Date.now();
  const tasks = Array.from({ length: 8 }, (_, i) => ({ id: 'task-' + i, execution: 'attempt-' + i, paused: true, automatic: i !== 0, scopes: ['host', 'ram'], growth: { host: i ? GB : 0.03 * GB, ram: 0 } }));
  const plan = (free, opts = {}) => ({
    at: now,
    config,
    ...forecast(
      [
        { kind: 'disk', id: 'host', at: now, total: 128 * GB, free: Math.floor(free), rate: 0 },
        { kind: 'memory', id: 'ram', at: now, total: 16 * GB, free: 4 * GB, rate: 0 },
      ],
      tasks,
      { now, config, ...opts }
    ),
  });
  const stuck = plan(4.94 * 2 ** 30);
  assert.match(stuck.alerts.join(' '), /No paused task fits/);
  assert.equal(stuck.supervised, undefined);
  for (const opts of [{ hold: true }, { incomplete: true }]) assert.equal(plan(18.95 * 2 ** 30, opts).supervised, undefined);
  const relief = plan(18.95 * 2 ** 30);
  assert.equal(relief.ready, false);
  assert.equal(relief.resume, undefined);
  assert.equal(relief.supervised, 'attempt-0');
  await saveState('current', relief);
  const request = { recovery: true, execution: 'attempt-0', unpause: 'manual', supervised: true };
  assert.ok(await barrier());
  assert.ok(await barrier({ ...request, execution: 'attempt-1' }));
  assert.ok(await barrier({ ...request, supervised: false }));
  await withCapacity(request, async () => assert.equal(await barrier(request), null));
  assert.ok(await barrier(request));
  tasks[0].paused = false;
  assert.equal(plan(18.95 * 2 ** 30).supervised, undefined);
});

test('failed capacity check before recovery dispatch leaves no ambiguous launch behind', async t => {
  await fixture(t);
  await saveState('managed', { at: Date.now() });
  await assert.rejects(withCapacity({ recovery: true, execution: 'never-launched' }, assert.fail), { code: 'EAGAIN' });
  assert.equal(await readState('dispatch'), null);
});

test('a missing private archive receipt cannot silently become a successful completion', async t => {
  const { homeDir, sessionId } = await fixture(t);
  const events = [];
  const ready = await prepareCodexForkCompletionCleanup({ action: { applies: true, containerName: sessionId }, sessionInfo: { privateCodex: true, tool: 'codex' }, homeDir, logEvent: (event, details) => events.push(details.cause) });
  assert.equal(ready, false);
  assert.deepEqual(events, ['MISSING_PRIVATE_RECEIPT']);
});

test('dry run inventories pending ownership, copies, mappings, sidecars, quarantine and crash staging', async t => {
  const options = await fixture(t);
  const { sqlite, homeDir, sessionId } = options;
  await prepareTaskDatabases({ sessionId, sqlite, env: {} });
  const root = join(sqlite + '-forks', sessionId);
  for (const dir of ['work/.quarantine-x', 'merge-abc123', 'private']) await mkdir(join(root, dir));
  for (const file of ['work/.quarantine-x/db', 'merge-abc123/copy', 'private/out', 'work/x.sqlite-wal', 'work/x.sqlite-journal', 'work/x.sqlite-shm', 'base/.x.sqlite.ids', '.await-removal']) await writeFile(join(root, file), '1234');
  const {
    before: [row],
  } = await reconcile(['--dry-run', sessionId], { homeDir });
  assert.equal(row.owner, sessionId);
  for (const key of ['quarantine', 'staging', 'private', 'wal', 'journal', 'shm', 'mapping']) assert.equal(row.storage[key], 4, key);
  assert.equal(row.storage.work, 12);
  assert.match(await dispatchHold(options), /settlement/);
});

import { readdir } from 'node:fs/promises';
import { withSharedAuthRefreshLock } from '../src/lib/auth/shared-auth-refresh-lock.mjs';
import { checkDispatch } from '../src/lib/queue/dispatch.mjs';
test('an unmarked maintenance lock or queued writer blocks even final dispatch, without creating probe files', { timeout: 10000 }, async t => {
  const options = await fixture(t);
  const directory = join(options.sqlite, '.maintenance');
  await mkdir(directory, { mode: 0o700 });
  assert.equal(await dispatchHold(options), undefined);
  assert.deepEqual(await readdir(directory), []);
  const ticket = 'ticket-0000000000000001-' + '0'.repeat(36);
  for (const lockName of [ticket, 'history.lock']) {
    await withDispatch({ ...options, backend: 'docker' }, async () => {
      await withSharedAuthRefreshLock({ directory, lockName }, async () => {
        assert.match(await dispatchHold(options), /settlement/);
        await assert.rejects(checkDispatch(options.homeDir, true), { capacity: true });
      });
      return { success: false };
    });
    assert.equal(await dispatchHold(options), undefined);
  }
  assert.deepEqual((await readdir(directory)).sort(), ['history.lock', ticket]);
});

test('a verified intentionally kept Docker fork permits dispatch and still settles on later removal', { timeout: 15000 }, async t => {
  const { applyDockerTaskContainerCompletionAction } = await import('../src/lib/sessions/monitor/docker-completion.mjs');
  const { settleRemovedForks } = await import('../src/lib/docker/isolation/failed-launch-cleanup.mjs');
  const options = await fixture(t);
  const { homeDir, sessionId, sqlite } = options;
  await prepareTaskDatabases({ sessionId, sqlite, env: {} });
  const action = { applies: true, containerName: sessionId, shouldRemove: false };
  const sessionInfo = { tool: 'codex', terminalObservation: { exitCode: 0 } };
  let state = 'exited';
  const runner = { inspectDockerContainerState: async () => state, listRunningDockerNames: async () => [] };
  assert.equal(await prepareCodexForkCompletionCleanup({ sessionInfo, homeDir, action, runner }), true);
  await applyDockerTaskContainerCompletionAction(action, { sessionInfo });
  assert.equal(await dispatchHold(options), undefined);
  state = 'removed';
  await settleRemovedForks({ homeDir, runnerProvider: async () => runner });
  assert.deepEqual((await reconcile([sessionId], { homeDir })).alreadySettled, [sessionId]);
});

test('legacy screen launcher checks pending settlement before starting the worker', { timeout: 15000 }, async t => {
  const { executeStartScreen } = await import('../src/lib/telegram/messages/telegram-command-execution.mjs');
  const { homeDir, sqlite } = await fixture(t);
  const previous = { HOME: process.env.HOME, PATH: process.env.PATH };
  t.after(() => Object.assign(process.env, previous));
  process.env.HOME = homeDir;
  process.env.PATH = homeDir + ':' + previous.PATH;
  await mkdir(sqlite + '-forks/task', { recursive: true });
  await writeFile(sqlite + '-forks/task/.finalizing', '{}');
  await writeFile(join(homeDir, 'start-screen'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const result = await executeStartScreen('solve', []);
  assert.equal(result.success, false);
  assert.equal(result.capacity, true);
  assert.match(result.error, /settlement/);
});

import { readFile } from 'node:fs/promises';
import { withEditReceipt } from './helpers/telegram-receipt.mjs';
import { initI18n } from '../src/lib/i18n/i18n.mjs';
import { monitorSessions, trackSession, resetSessionMonitorForTests } from '../src/lib/sessions/monitor/index.mjs';

test('Box keeps its original card finishing through removal and late import, then retries only delivery', { timeout: 20000 }, async t => {
  const options = await fixture(t);
  const { homeDir, sqlite, sessionId } = options;
  await initI18n();
  resetSessionMonitorForTests();
  t.after(() => resetSessionMonitorForTests());
  const id = 'a'.repeat(64),
    uuid = 'f1256b35-b57a-4c96-a956-0aa9aafd98a7';
  const startTime = new Date(Date.now() - 120000),
    endTime = new Date(Date.now() - 10000).toISOString();
  const root = join(sqlite + '-forks', sessionId);
  const archive = join(sqlite + '-archive', sessionId);
  await prepareTaskDatabases({ sqlite, sessionId, env: { HIVE_MIND_CODEX_SQLITE_MODE: 'changes' }, owner: 7 });
  trackSession(sessionId, { sessionId, executionUuid: uuid, observedContainerId: id, tool: 'codex', privateCodex: true, requesterUserId: 7, isolationBackend: 'docker', launchAttempt: 1, chatId: 11, messageId: 17, messageThreadId: 8, startTime, command: 'solve', resolvedPullRequestUrl: 'https://github.com/example/repo/pull/2' });
  let state = 'exited',
    attempts = 0;
  const events = [];
  const telegram = {
    editMessageText: withEditReceipt((chat, message, _, text) => {
      events.push([chat, message, text.includes('Merging codex data...') ? 'merging' : 'other']);
      return { message_thread_id: 8 };
    }),
    deliverCompletion: async (_, info, message) => {
      if (!message) return { pending: 'missing' };
      const receipt = JSON.parse(await readFile(join(archive, 'receipt.json')));
      const late = await readFile(join(archive, receipt.digest, 'output', 'late'), 'utf8').catch(() => 'missing');
      events.push([info.chatId, info.messageId, info.messageThreadId, info.terminalObservation.database, late, await dispatchHold(options)]);
      if (++attempts === 1) return { pending: 'verify' };
      return { message_id: info.messageId };
    },
  };
  const tick = () =>
    monitorSessions({ telegram }, false, {
      homeDir,
      isolationRunner: { inspectDockerContainerState: async () => state, listRunningDockerNames: async () => [] },
      statusProvider: async () => ({ exists: true, uuid, sessionName: sessionId, status: 'executed', exitCode: 0, dockerState: state, endTime, processIds: { containerId: id } }),
      dockerPreservationRun: async (_, args) => ({ stdout: args[1] === 'diff' ? '' : JSON.stringify([id, '/' + sessionId, state, 0, startTime, endTime, uuid, sessionId, 'task-image']) }),
      removeDockerContainer: async target => {
        events.push(['removal', target, Boolean(await dispatchHold(options))]);
        await writeFile(join(root, 'private', 'output', 'late'), 'preserved');
        state = 'removed';
        return { success: true };
      },
      lookupLinkedPullRequest: async () => null,
      lookupPullRequestState: async () => null,
    });
  await tick();
  await tick();
  await tick();
  assert.deepEqual(events, [[11, 17, 'merging'], ['removal', id, true], ...[1, 2].map(() => [11, 17, 8, 'settled', 'preserved', undefined])]);
});

import { resumeGeneration } from '../src/recovery/manager-resume.mjs';
import { readSettlement } from '../src/codex-state/settlement.mjs';
import { finishCodexTask } from '../src/codex-state/forks.mjs';
import { confirmedRemoval } from '../src/codex-state/receipt.mjs';

for (const manager of [true, false])
  test('restart rotates retained Codex receipts before ' + (manager ? 'manager' : 'Telegram') + ' launch and refuses pending settlement', { timeout: 20000 }, async t => {
    const options = await fixture(t);
    const { homeDir, sessionId: name, sqlite, measure } = options;
    const root = join(sqlite + '-forks', name);
    const execution = 'f1256b35-b57a-4c96-a956-0aa9aafd98a7',
      containerId = 'a'.repeat(64);
    const observed = { name, execution, containerId, state: 'exited', started: new Date(Date.now() - 120000).toISOString(), exitCode: 137 };
    const info = { sessionId: name, dockerContainerName: name, observedContainerId: containerId, executionUuid: execution, isolationBackend: 'docker', privateCodex: true, requesterUserId: 7, retainedForResume: true, chatId: 11, messageId: 17, messageThreadId: 8, startTime: observed.started };
    await mkdir(process.env.HIVE_MIND_STATE_DIR, { recursive: true });
    await writeFile(join(process.env.HIVE_MIND_STATE_DIR, 'sessions.json'), JSON.stringify({ version: 1, sessions: { [name]: info } }));
    const args = { homeDir, sessionId: name, owner: 7 };
    await prepareTaskDatabases({ sqlite, sessionId: name, env: { HIVE_MIND_CODEX_SQLITE_MODE: 'changes' }, owner: 7 });
    const work = join(root, 'private', 'output');
    for (const file of ['modified1', 'modified2', 'modified3', 'untracked']) await writeFile(join(work, file), file);
    assert.equal(await finishCodexTask({ ...args, retain: true }), true);
    const previous = await readSettlement(root);
    const launch = async () => {
      assert.equal(await readSettlement(root), null);
      await assert.rejects(readFile(join(root, '.merged-generation')), { code: 'ENOENT' });
      for (const file of ['modified1', 'modified2', 'modified3', 'untracked']) assert.equal(await readFile(join(work, file), 'utf8'), file);
      return { success: true };
    };
    const resume = (preview = false) => resumeGeneration({ execution, name, containerId, manager, preview, owner: 7 }, launch, { probe: async () => observed, homeDir, measure });
    await resume(true);
    assert.deepEqual(await readSettlement(root), previous);
    await writeFile(join(root, '.finalizing'), '{}');
    await assert.rejects(resume(), /settlement/);
    await rm(join(root, '.finalizing'));
    assert.equal((await resume()).success, true);
    assert.equal(await readSettlement(root), null);
    const events = [];
    assert.equal(await finishCodexTask({ ...args, retain: true, onTiming: e => events.push(e.outcome) }), true);
    const current = await readSettlement(root);
    assert.deepEqual(events, ['merged']);
    assert.ok(previous.writer && current.writer && current.writer !== previous.writer);
    const receipt = await readFile(join(root, '.settlement.json'));
    await writeFile(join(root, '.settlement.json'), JSON.stringify(previous));
    await assert.rejects(readSettlement(root), /writer/);
    await writeFile(join(root, '.settlement.json'), receipt);
    assert.equal(await finishCodexTask(args), true);
    const removal = JSON.parse(await readFile(join(sqlite, '.maintenance', 'settled', name + '.json')));
    assert.equal(removal.writer, current.writer);
    assert.equal(await confirmedRemoval(sqlite, name, { ...removal, writer: previous.writer }, 7), false);
    assert.equal(await confirmedRemoval(sqlite, name, removal, 7), true);
  });

test('manual retirement refuses a stale inventory and direct merge cannot bypass retained Docker ownership', { timeout: 15000 }, async t => {
  const { execFileSync } = await import('node:child_process');
  const { settleRemovedForks } = await import('../src/lib/docker/isolation/failed-launch-cleanup.mjs');
  const { homeDir, sessionId, sqlite } = await fixture(t);
  const root = join(sqlite + '-forks', sessionId);
  await prepareTaskDatabases({ sqlite, sessionId, env: { HIVE_MIND_CODEX_SQLITE_MODE: 'changes' }, owner: 7 });
  const identity = JSON.parse(await readFile(join(root, '.private.json')));
  await finishCodexTask({ homeDir, sessionId, owner: 7, retain: true });
  const receipt = await readSettlement(root);
  const runner = { inspectDockerContainerState: async () => 'removed', listRunningDockerNames: async () => [], forkUnused: async () => true };
  await settleRemovedForks({ homeDir, runnerProvider: async () => runner, identities: new Map([[sessionId, { ...identity, writer: 'prior' }]]) });
  assert.deepEqual(await readSettlement(root), receipt);
  assert.throws(() => execFileSync(process.execPath, ['src/codex-state/forks.mjs', 'merge', sessionId], { env: { HOME: homeDir, PATH: homeDir }, stdio: 'pipe' }), /sqlite-reconcile/);
  assert.deepEqual(await readSettlement(root), receipt);
  const result = await reconcile(['--apply', sessionId], { homeDir, runnerProvider: async () => runner });
  assert.deepEqual(result.verified, [sessionId]);
});

import { getActiveSessionCount, getSessionPhases, getActiveSessions } from '../src/lib/sessions/monitor/index.mjs';

test('Translator counts one in-place execution through recovery without discarding either monitor record', async t => {
  await fixture(t);
  await initI18n();
  resetSessionMonitorForTests();
  t.after(() => resetSessionMonitorForTests());
  const original = { sessionId: 'original', executionUuid: 'exec', isolationBackend: 'docker', observedContainerId: 'a'.repeat(64), startTime: new Date() };
  const recovered = { ...original, sessionId: 'recovery', dockerContainerName: 'original', observedContainerId: undefined, killRecoveryOfSession: 'original', recoveryLifecycle: { kind: 'container', startedAt: new Date().toISOString() } };
  trackSession('original', original);
  trackSession('recovery', recovered);
  const queue = { processing: new Map([['q', { id: 'q', sessionName: 'original' }]]) };
  assert.equal(getActiveSessions().length, 2);
  assert.equal(getActiveSessionCount(), 1);
  assert.equal(getSessionPhases().tracked, 1);
  assert.equal(getSessionPhases().recovering, 1);
  for (const sessions of [getActiveSessions(), getActiveSessions().reverse()]) {
    const tasks = snapshotTasks({ sessions, queue });
    assert.deepEqual(Object.keys(tasks), ['recovery']);
    const { counts, busy } = describeInstanceState({ tasks });
    assert.equal(busy, 1);
    assert.equal(counts.running, 0);
    assert.equal(counts.starting, 1);
  }
  recovered.observedContainerId = original.observedContainerId;
  assert.equal(getActiveSessionCount(), 1);
  recovered.observedContainerId = 'b'.repeat(64);
  assert.equal(getActiveSessionCount(), 2);
  recovered.observedContainerId = original.observedContainerId;
  recovered.executionUuid = 'another';
  assert.equal(getActiveSessionCount(), 2);
});
