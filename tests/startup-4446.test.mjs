/** @hive-mind-test-suite default */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startupClock, preparationFailure, gatedFailure } from '../src/lib/docker/isolation/start-gate.mjs';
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
  const stages = [];
  const options = { homeDir, tool: 'codex', sessionId: 'attempt', env: {}, onStage: stage => stages.push(stage) };
  const { sqlite } = codexStatePaths(homeDir);
  const { root, work } = forkPaths(sqlite, options.sessionId);
  await fs.mkdir(sqlite, { recursive: true, mode: 0o700 });
  const file = 'thread_history_1.sqlite';
  const writer = new DatabaseSync(path.join(sqlite, file));
  try {
    writer.exec('CREATE TABLE history(id INTEGER); INSERT INTO history VALUES(7); BEGIN EXCLUSIVE');
    await assert.rejects(prepareDockerIsolationHostPaths(options), error => {
      assert.equal(error.preparationStage, 'sqlite-fork');
      assert.deepEqual(stages, ['projection', 'native-auth', 'tool-data', 'history', 'codex-state', 'operator-auth', 'rollout-aliases', 'sqlite-fork']);
      assert.equal(error.errcode, 5);
      const failure = preparationFailure(error.preparationStage, error, true);
      assert.ok(failure.elapsedMs >= failure.queueMs && failure.queueMs >= 0);
      assert.deepEqual(failure, { lock: 'history.lock', category: 'contention', queueMs: failure.queueMs, elapsedMs: failure.elapsedMs, stage: 'sqlite-fork', code: 'SQLITE_BUSY', retryable: true, cleanup: 'verified' });
      assert.equal(preparationFailure(error.preparationStage, error, false).retryable, false);
      const [row] = joinHistory([], [{ sessionName: 'attempt', reason: `Stage ${failure.stage} (${failure.code}), cleanup verified, retryable true.` }]);
      assert.equal(row.code, 'SQLITE_BUSY');
      assert.equal(row.retryable, true);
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
  const databaseWorker = new URL('../experiments/issue-4461/fork-copy-failure.mjs', import.meta.url);
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  await fs.mkdir(sqlite, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(sqlite, 'thread_history_1.sqlite'));
  db.exec('CREATE TABLE history(id INTEGER)');
  db.close();
  await assert.rejects(prepareDockerIsolationHostPaths({ tool: 'codex', homeDir, sessionId: 'attempt', env: {}, databaseWorker }), error => {
    assert.equal(error.code, 'EBUSY');
    assert.equal(error.cleanupFailed, true);
    assert.deepEqual(preparationFailure(error.preparationStage, error, true), { lock: 'history.lock', category: 'contention', queueMs: error.queueMs, elapsedMs: error.elapsedMs, stage: 'sqlite-fork', code: 'EBUSY', retryable: false, cleanup: 'unconfirmed' });
    return true;
  });
});

import { buildExecuteAndUpdateMessage } from '../src/lib/telegram/messages/telegram-command-execution.mjs';
import { createIsolationAwareQueueCallback } from '../src/lib/telegram/isolation.mjs';
import { createSessionStore, readLaunchFailedEvents } from '../src/lib/sessions/store.mjs';
import { resetSessionMonitorForTests, monitorSessions, setSessionStore, trackSession, untrackSession, getTrackedSessionInfo } from '../src/lib/sessions/monitor/index.mjs';
import { collectTaskEvidence, groupTaskFailuresBySignature } from '../src/hive-manager/task/lib/inspection.mjs';

const session = '67263ea6-14a0-4d69-9744-010d8161a3d3';
const execution = 'e4df706b-55a2-48a6-8ce3-aff5f999658d';

test('queue history keeps the exit reason beside the request and preserves both identifiers', async () => {
  const queue = new SolveQueue({ autoStart: false, executeCallback: async () => ({ success: true, sessionId: session, executionUuid: execution }) });
  queue.getExternalProcessingSnapshot = async () => ({ items: [] });
  const url = 'https://github.com/a/b/issues/3';
  const item = queue.enqueue({ url, args: [url], tool: 'codex' });
  queue.queues.codex.shift();
  item.setStarting();
  await queue.executeItem(item);
  queue.recordSessionCompletion({ sessionName: session, command: 'solve', exitCode: 1, status: 'failed' });
  const status = await queue.formatDetailedStatus();
  assert.ok(status.includes('[a/b#3](' + url + ') — exit code 1 (`' + session + '`) (`' + execution + '`)'), status);
});

for (const route of ['direct', 'queued'])
  test(route + ' setup failure owns the terminal edit and survives restart with redacted evidence', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gate-'));
    const store = createSessionStore({ dir });
    resetSessionMonitorForTests();
    setSessionStore(store);
    t.after(async () => {
      resetSessionMonitorForTests();
      await fs.rm(dir, { recursive: true, force: true });
    });
    const edits = [];
    const ctx = {
      from: { id: 7 },
      chat: { id: 42 },
      telegram: {
        editMessageText: async (chat, id, inline, text) => {
          edits.push(text);
        },
      },
    };
    const message = { chat: ctx.chat, message_id: 100 };
    const args = ['https://github.com/o/r'];
    let owned;
    const runner = {
      generateSessionId: () => session,
      executeWithIsolation: async () => {
        await monitorSessions(ctx, false, { onlySession: session, isolationRunner: runner });
        owned = getTrackedSessionInfo(session)?.launchOwned;
        return { success: false, sessionId: session, executionUuid: execution, exitCode: 124, error: 'Setup failed', preparation: { stage: 'gate', code: 'ETIMEDOUT', cleanup: 'verified', retryable: false, prior: { stage: 'git-config', code: 'EACCES', syscall: 'open', path: 'SECRET' } }, startupTimings: [{ stage: 'readiness', elapsedMs: 28, durationMs: 5, raw: 'SECRET' }] };
      },
    };
    if (route === 'direct') {
      const execute = buildExecuteAndUpdateMessage({ resolveIsolation: async () => ({ backend: 'docker', runner }), trackSession, untrackSession, formatStartingWorkSessionMessage: () => 'Starting' });
      await execute(ctx, message, 'solve', args, 'Issue', 'docker', 'codex');
      assert.ok(edits.at(-1).includes(execution));
      assert.doesNotMatch(edits.at(-1), /has no log/);
    } else {
      const execute = createIsolationAwareQueueCallback('docker', runner, trackSession, null, false, null, untrackSession);
      await execute({ id: 'solve-123-abcd', ctx, args, messageInfo: { messageId: 100 }, tool: 'codex' });
    }
    await store.flush();
    assert.equal(owned, true);
    const events = await readLaunchFailedEvents({ dir });
    const [row] = joinHistory([], events);
    assert.equal(row.execution, execution);
    assert.equal(row.exitCode, 124);
    assert.equal(row.stage, 'gate');
    assert.equal(row.retryable, false);
    assert.equal(row.prior.stage, 'git-config');
    assert.equal(row.prior.code, 'EACCES');
    assert.equal(row.prior.syscall, 'open');
    assert.equal(row.timings[0].durationMs, 5);
    assert.doesNotMatch(JSON.stringify(events), /SECRET/);
  });

test('a real wrapper exit and gate failure join onto the right execution attempt', async () => {
  const failure = { uuid: execution, session, status: 'launch-failed', exitReason: 'Stage gate (ETIMEDOUT), cleanup verified, retryable true.', exitCode: 124, endTime: '2026-12-26T14:00:06Z' };
  const wrapper = { uuid: execution, status: 'executed', exitCode: 124, options: { sessionName: session, isolated: 'docker' } };
  for (const records of [
    [wrapper, failure],
    [{ ...wrapper, exitCode: 0, attempt: { number: 2, startedAt: '2026-12-26T14:01:00Z' }, attemptHistory: [{ number: 1, exitCode: 124, sessionName: session }] }, failure],
  ]) {
    const report = await collectTaskEvidence(records, { uuid: session });
    assert.equal(report.evidence.signature, 'startup-gate');
    assert.equal(report.exitCode, 124);
    const { groups } = await groupTaskFailuresBySignature(records);
    assert.deepEqual(
      groups.map(g => [g.signature, g.count]),
      [['startup-gate', 1]]
    );
    assert.doesNotMatch(groups[0].kind, /pre-container/);
  }
});

test('a gate timeout preserves the first failed operation and never overrides a permanent refusal', () => {
  const stage = 'git-config';
  const failure = gatedFailure({ stage, error: { code: 'EACCES', syscall: 'open', path: 'SECRET' } }, 124, true);
  assert.deepEqual(failure.prior, { stage, code: 'EACCES', syscall: 'open', cleanup: 'verified', retryable: false });
  assert.equal(failure.code, 'ETIMEDOUT');
  assert.equal(failure.retryable, false);
  assert.equal(gatedFailure({ stage, error: { code: 'EIO' } }, 124, true).retryable, true);
  assert.equal(gatedFailure({ stage, error: { code: 'EIO' } }, 124, false).retryable, false);
});

test('queue restart preserves final request outcomes without counting pending or superseded retries', async () => {
  const records = [];
  const track = (queueItemId, launchAttempt, sessionName, extra = {}) => records.push({ type: 'track', sessionName, sessionInfo: { queueItemId, launchAttempt, ...extra } });
  const fail = sessionName => records.push({ type: 'complete', sessionName, status: 'launch-failed', reason: 'Stage gate (ETIMEDOUT)', exitCode: 124 });
  track('retried', 1, 'first');
  fail('first');
  track('retried', 2, 'started');
  track('waiting', 1, 'backoff');
  fail('backoff');
  track('refused', 1, 'transient');
  fail('transient');
  track('refused', 2, session, { executionUuid: execution });
  fail(session);
  track('exited', 1, 'worker', { completionExitCode: 1, completionStatus: 'failed' });
  records.push({ type: 'complete', sessionName: 'worker', status: 'removed', reason: 'retained-container-removed', exitCode: 1 });
  const fsImpl = { promises: { readFile: async () => records.map(entry => JSON.stringify(entry)).join('\n') } };
  assert.equal((await readLaunchFailedEvents({ fsImpl })).length, 5);
  const queue = new SolveQueue({ autoStart: false });
  const options = { fsImpl, isQueued: id => id === 'waiting' };
  assert.equal(await queue.hydrateRecentFailures(options), 2);
  assert.equal(await queue.hydrateRecentFailures(options), 0);
  assert.equal(queue.stats.totalFailed, 2);
  assert.deepEqual(
    queue.failed.map(item => item.id),
    ['refused', 'exited']
  );
  assert.equal(queue.failed[0].executionUuid, execution);
  assert.match(queue.failed[1].error, /exit.*1/i);
});

import { copyDockerGitConfig } from '../src/lib/docker/isolation/git-config.mjs';
import { copyDockerProjectedFile } from '../src/lib/agents/tools/runtime/provider-projection.mjs';

test('Git directory and provider installer refusals retain safe codes through a wrapper timeout', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-4446-config-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { PATH: dir };
  const file = { target: '/private-command', content: 'private-content' };
  const verify = (stage, code) => error => {
    const failure = gatedFailure({ stage, error }, 124, true);
    assert.equal(failure.prior.code, code);
    if (stage === 'git-config') assert.equal(failure.prior.syscall, 'fstat');
    if (!code.startsWith('DOCKER_EXIT_')) assert.equal(failure.retryable, false);
    assert.doesNotMatch(JSON.stringify(failure), /private-command|private-content/);
    return true;
  };
  await assert.rejects(copyDockerGitConfig('task', { ...file, source: dir }, env), verify('git-config', 'EISDIR'));
  await assert.rejects(copyDockerProjectedFile('task', file, env), verify('provider-config', 'ENOENT'));
  await fs.writeFile(path.join(dir, 'docker'), '#!/bin/sh\n/bin/cat >/dev/null\nexit 17\n', { mode: 0o700 });
  await assert.rejects(copyDockerProjectedFile('task', file, env), verify('provider-config', 'DOCKER_EXIT_17'));
});

test('storage validation diagnoses unsafe authentication, unsupported selectors and invalid fork policy', async t => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-4446-invalid-'));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  const check = (env, stage, code) =>
    assert.rejects(prepareDockerIsolationHostPaths({ tool: 'codex', homeDir, sessionId: 'attempt', env }), error => {
      const failure = preparationFailure(error.preparationStage, error, true);
      assert.equal(failure.stage, stage);
      assert.equal(failure.code, code);
      assert.equal(failure.retryable, false);
      return true;
    });
  await check({ CODEX_ROLLOUT_HOME: '/unsupported' }, 'projection', 'ENOTSUP');
  await check({ HIVE_MIND_CODEX_SQLITE_MODE: 'unsupported' }, 'codex-state', 'EINVAL');
  await fs.mkdir(codexStatePaths(homeDir).auth, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(codexStatePaths(homeDir).auth, 'unexpected'), 'private-content');
  await check({}, 'operator-auth', 'UNSAFE_STORAGE');
  await fs.unlink(path.join(codexStatePaths(homeDir).auth, 'unexpected'));
  const { sqlite } = codexStatePaths(homeDir);
  await fs.mkdir(sqlite, { recursive: true, mode: 0o700 });
  const orphan = path.join(sqlite, 'custom_1.sqlite-wal');
  await fs.writeFile(orphan, 'private-content');
  await check({}, 'sqlite-fork', 'SQLITE_ORPHANED_SIDECAR');
  assert.equal(await fs.readFile(orphan, 'utf8'), 'private-content');
});

test('Pay3flow #39 attributes the late Git copy only when the exit precedes it', async () => {
  const { startupEvidence, gateDiagnosis } = await import('../src/lib/cli/tasks/launch-failure.mjs');
  const copyAfterExitMs = Date.parse('2026-12-27T18:02:38.063Z') - Date.parse('2026-12-27T18:01:33.822Z');
  const failure = gatedFailure({ stage: 'git-config', error: { code: 'DOCKER_EXIT_1' } }, 124, true);
  const startup = startupEvidence({ ...failure, wrapperExit: 124, copyAfterExitMs });
  const expected = 'The solver never started. The container exited 124 while waiting for startup release. The launcher attempted to copy Git configuration about 64 seconds after the container exited. The reason for the launch delay is unknown.';
  assert.equal(gateDiagnosis(startup), expected);
  assert.doesNotMatch(gateDiagnosis({ ...startup, copyAfterExitMs: -1 }), /Git/);
  assert.equal(gateDiagnosis(startup, 137), undefined);
  assert.equal(gateDiagnosis({ stage: 'git-config' }, 124), undefined);
});

test('a malformed Git source cannot clobber the disposable copy or imply a credential failure', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-config-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  const target = path.join(dir, 'target');
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH };
  await fs.writeFile(path.join(dir, 'docker'), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o700 });
  await fs.writeFile(target, 'preserved');
  await assert.rejects(copyDockerGitConfig('task', { source, target }, env), { code: 'ENOENT' });
  await fs.writeFile(source, '[broken\nsecret-sentinel');
  await assert.rejects(copyDockerGitConfig('task', { source, target }, env), e => e.code === 'INVALID_GIT_CONFIG' && !e.message.includes('sentinel'));
  assert.equal(await fs.readFile(target, 'utf8'), 'preserved');
  const valid = '[user]\n name = fixture\n';
  await fs.writeFile(source, valid, { mode: 0o400 });
  await copyDockerGitConfig('task', { source, target }, env);
  assert.equal(await fs.readFile(target, 'utf8'), valid);
});

test('cleanup checks release receipts and leaves the external router alone', async () => {
  const { cleanupFailedLaunch } = await import('../src/lib/docker/isolation/launch-cleanup.mjs');
  for (const receipt of [{ leaseCount: -1 }, { leaseCount: 0, error: 'busy' }, { leaseCount: 1, ok: false }]) {
    assert.equal(await cleanupFailedLaunch({ sidecar: {}, releaseFormal: async () => receipt }), false);
  }
  assert.equal(await cleanupFailedLaunch({ router: { tokenId: 'id' }, releaseRouter: async () => ({ revoked: true, success: false }) }), false);
  let called = false;
  assert.equal(
    await cleanupFailedLaunch({
      router: { external: true },
      releaseRouter: async () => {
        called = true;
      },
    }),
    true
  );
  assert.equal(called, false);
});

test('retained cleanup preserves fourteen exits and never turns an ambiguous cleanup into a queue failure', async () => {
  const rows = [];
  const names = ['54d22ce2', 'af472665', '19589cb1', 'b19227b5', ...Array.from({ length: 10 }, (_, i) => 'fixture-' + i)];
  const track = (sessionName, executionUuid, launchAttempt, completionExitCode, completionNotifiedAt) => rows.push({ type: 'track', sessionName, sessionInfo: { executionUuid, launchAttempt, queueItemId: executionUuid, completionExitCode, completionStatus: 'failed', completionNotifiedAt } });
  const remove = (sessionName, executionUuid, launchAttempt, ts) => rows.push({ type: 'complete', sessionName, executionUuid, launchAttempt, ts, status: 'launch-failed', reason: 'retained-container-removed', exitCode: 1 });
  track(names[0], 'earlier', 1, 137, 'earlier');
  remove(names[0], 'earlier', 1, 'cleanup');
  for (const [i, name] of names.entries()) {
    track(name, 'execution-' + i, 1, 1, 'exit-' + i);
    remove(name, 'execution-' + i, 1, 'batch-' + Math.floor(i / 6));
  }
  remove(names[0], undefined, undefined, 'ambiguous-session');
  track(names[1], 'execution-1', 2, 137, 'later');
  remove(names[1], 'execution-1', undefined, 'ambiguous-attempt');
  remove('lost', undefined, undefined, 'missing');
  const fsImpl = { promises: { readFile: async () => rows.map(row => JSON.stringify(row)).join('\n') } };
  const events = await readLaunchFailedEvents({ fsImpl });
  assert.deepEqual(
    events.slice(1, 15).map(e => [e.exitCode, e.ts, e.cleanupAt]),
    names.map((_, i) => [1, 'exit-' + i, 'batch-' + Math.floor(i / 6)])
  );
  assert.deepEqual(
    events.slice(15).map(e => [e.status, e.exitCode, e.ts, e.queueItemId]),
    Array.from({ length: 3 }, () => ['unknown', null, null, undefined])
  );
  assert.doesNotMatch(events[1].reason, /unavailable|launch-failed/i);
  const queue = new SolveQueue({ autoStart: false });
  // A second attempt supersedes one of the fourteen. The earlier execution
  // with the same session name is still a separate queue request.
  assert.equal(await queue.hydrateRecentFailures({ fsImpl }), 14);
  assert.equal(await queue.hydrateRecentFailures({ fsImpl }), 0);
  assert.deepEqual(
    queue.failed.slice(0, 2).map(e => [e.id, e.sessionOutcome.exitCode]),
    [
      ['earlier', 137],
      ['execution-0', 1],
    ]
  );
});
