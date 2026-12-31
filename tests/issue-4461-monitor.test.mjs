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

test('a missing footer, changed Docker identity, edits or unpushed commits prevent automatic removal', async () => {
  const { verifyDisposableLayer } = await import('../src/lib/sessions/monitor/docker-preservation.mjs');
  const { buildDockerTaskContainerCompletionAction: build, applyDockerTaskContainerCompletionAction: apply } = await import('../src/lib/sessions/monitor/docker-completion.mjs');
  const { describeKillCause } = await import('../src/lib/sessions/kill/diagnostics.mjs');
  const sessionInfo = { sessionId: 'worker', executionUuid: 'exec', isolationBackend: 'docker', command: 'solve' };
  const base = { sessionInfo, status: 'executed', dockerState: 'exited', env: {} };
  for (const status of ['executed', 'completed']) {
    const action = build({ ...base, status, exitCode: null });
    assert.equal(action.successful, false);
    assert.equal(action.shouldRemove, false);
  }
  const id = 'a'.repeat(64);
  const endTime = '2026-12-29T12:00:00Z';
  const statusResult = { uuid: 'exec', exitCode: 0, dockerState: 'exited', endTime, processIds: { containerId: id } };
  const identity = [id, '/worker', 'exited', 0, '2026-12-29T11:00:00Z', endTime, 'exec', 'worker', 'image'];
  let observed = identity;
  let diff = '';
  const run = async (_cmd, args) => ({ stdout: args[1] === 'inspect' ? JSON.stringify(observed) : diff });
  const check = () => verifyDisposableLayer({ sessionInfo, statusResult, exitCode: 0, run });
  for (const [i, value] of [
    [0, 'b'.repeat(64)],
    [1, '/other'],
    [2, 'running'],
    [6, 'another'],
    [7, 'other'],
    [8, 'start-command-resume/worker:1'],
  ]) {
    observed = [...identity];
    observed[i] = value;
    assert.equal(await check(), undefined);
  }
  observed = identity;
  for (diff of ['A /tmp/repo/untracked', 'C /tmp/repo/.git/refs/heads/branch']) {
    assert.equal(await check(), undefined);
  }
  diff = '';
  let walks = 0;
  let competingResult = 'not checked';
  const competing = async (...args) => {
    if (args[1][1] === 'diff') {
      walks++;
      competingResult = await check();
      throw new Error('daemon unavailable');
    }
    return run(...args);
  };
  assert.equal(await verifyDisposableLayer({ sessionInfo, statusResult, exitCode: 0, run: competing }), undefined);
  assert.equal(walks, 1);
  assert.equal(competingResult, undefined);
  const preservation = await check();
  const action = build({ ...base, exitCode: 0, preservation });
  assert.equal(action.shouldRemove, true);
  for (const worker of [{ dirty: true }, { ahead: 2 }, { untracked: 1 }]) assert.equal(build({ ...base, exitCode: 0, preservation, sessionInfo: { ...sessionInfo, worker } }).shouldRemove, false);
  const removed = [];
  const removeDockerContainer = async target => {
    removed.push(target);
    return { success: true };
  };
  observed = [...identity];
  observed[4] = '2026-12-29T11:30:00Z';
  await apply(action, { removeDockerContainer });
  assert.deepEqual(removed, []);
  observed = identity;
  await apply(action, { removeDockerContainer });
  assert.deepEqual(removed, [id]);
  const cause = describeKillCause({ exitCode: 137, mainOom: true });
  assert.equal(cause.stoppedByOperator, false);
  assert.match(cause.evidence.join(' '), /Auto-commit and push are unconfirmed/);
});

test('the real session scanner retries an unavailable log but caches a verified empty scan', async t => {
  const { resolveCachedLastToolSessionId } = await import('../src/lib/sessions/completion-state.mjs');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'late log-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'working.log');
  const sessionInfo = {};
  const scan = () => resolveCachedLastToolSessionId({ sessionInfo, logPath });
  assert.equal((await scan()).scanned, false);
  assert.equal(sessionInfo.lastToolSessionId, undefined);
  await writeFile(logPath, 'Session ID: actual-session-id');
  assert.equal((await scan()).id, 'actual-session-id');
  await writeFile(logPath, '');
  assert.equal((await scan()).cached, true);
  assert.equal((await resolveCachedLastToolSessionId({ sessionInfo: {}, logPath })).scanned, true);
});

test('impossible disk readings cannot diagnose an out-of-space kill or replace a valid sample', async () => {
  const { describeObservedHostDisk, observeHostDiskForSession } = await import('../src/lib/sessions/monitor/host-disk.mjs');
  const info = {};
  const sample = bavail => observeHostDiskForSession(info, { statfs: async () => ({ bsize: 512, blocks: 4, bavail }) });
  await sample(2);
  for (const count of [null, -1, 5, NaN]) assert.equal(await sample(count), null);
  assert.equal(describeObservedHostDisk(info).availableBytes, 1024);
  assert.equal(describeObservedHostDisk({ ...info, hostDiskMinAvailableBytes: 2049 }), null);
  assert.equal((await sample(0)).availableBytes, 0);
});

test('a Docker quota requires fresh readings even inside the diagnostic sampling interval', async () => {
  const { shouldRefreshDockerFilesystemSize } = await import('../src/lib/sessions/monitor/filesystem.mjs');
  const now = Date.now();
  const session = { isolationBackend: 'docker', containerFilesystemLastObservedAt: new Date(now).toISOString() };
  assert.equal(shouldRefreshDockerFilesystemSize(session, { now }), false);
  session.containerResourceLimits = { diskBytes: 1024 };
  assert.equal(shouldRefreshDockerFilesystemSize(session, { now }), true);
  assert.equal(shouldRefreshDockerFilesystemSize(session, { now, stillRunning: false }), false);
});

test('a Docker failure survives a restart as provisional until the footer arrives or grace expires', async t => {
  const { shouldDeferUnverifiedDockerTerminal, clearUnverifiedDockerTerminalMarker, DOCKER_TERMINAL_FOOTER_GRACE_MS } = await import('../src/lib/sessions/monitor/docker-terminal.mjs');
  const { resolveStaleExecutingState } = await import('../src/lib/sessions/monitor/stale-executing.mjs');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let saved;
  let session = { isolationBackend: 'docker', logPath: 'worker.log', startTime: new Date(now - 300000).toISOString() };
  const persistSnapshot = () => {
    saved = globalThis.structuredClone(session);
  };
  const defer = () => shouldDeferUnverifiedDockerTerminal('worker', session, { exitCode: 1, persistSnapshot });
  assert.equal(defer(), true);
  session = globalThis.structuredClone(saved);
  now += DOCKER_TERMINAL_FOOTER_GRACE_MS - 1;
  assert.equal(defer(), true);
  now++;
  assert.equal(defer(), false);
  const poll = (alive, footer) => resolveStaleExecutingState('worker', session, {}, { persistSnapshot, exitFromLog: async () => footer, backendAlive: async () => alive });
  assert.equal(await poll(null), null);
  assert.equal(await poll(false), null);
  assert.ok(saved.dockerBackendGoneFirstSeenAt);
  assert.equal(await poll(true), null);
  assert.equal(saved.dockerBackendGoneFirstSeenAt, undefined);
  assert.equal((await poll(false, { finished: true, exitCode: 0 })).exitCode, 0);
  clearUnverifiedDockerTerminalMarker(session, persistSnapshot);
  assert.equal(saved.dockerTerminalUnverifiedFirstSeenAt, undefined);
});

test('launch acknowledgement is isolated per stream and absent on refused launches', async () => {
  const { confirmToolStart, withLaunchConfirmation } = await import('../src/recovery/tool-start.mjs');
  const seen = [];
  await Promise.all(
    ['a', 'b', 'refused'].map(name =>
      withLaunchConfirmation(
        () => seen.push(name),
        async () => {
          await Promise.resolve();
          if (name === 'refused') return;
          await confirmToolStart();
          await confirmToolStart();
        }
      )
    )
  );
  confirmToolStart();
  assert.deepEqual(seen.sort(), ['a', 'b']);
});

test('terminal timing separates exit, first detection, and later retries per attempt', async () => {
  const { buildKillCompletionSections, recordTerminalObservation } = await import('../src/lib/sessions/monitor/kill-sections.mjs');
  const { buildKillRecoveryNotice } = await import('../src/lib/sessions/kill/recovery.mjs');
  const { taskStatus } = await import('../src/lib/telegram/messages/task-status.mjs');
  const endedAt = '2026-12-29T23:43:28.417Z';
  // Use the known exhaustion time as a simulated observation, an upper bound on the incident.
  const detectedAt = '2026-12-29T23:48:34.208Z';
  const detectedAtMs = Date.parse(detectedAt);
  const sessionInfo = { sessionId: '27d5a167', executionUuid: '53946b31', launchAttempt: 6 };
  const statusResult = { finishedAt: endedAt, oomKilled: true };
  const report = await buildKillCompletionSections({ sessionInfo, statusResult, exitCode: 137, detectedAtMs });
  assert.equal(report.detectedAt, detectedAt);
  assert.equal(report.endedAt, endedAt);
  assert.equal(report.detectionDelayMs, 305791);
  const card = taskStatus('Failed\n' + 'x'.repeat(5000) + '\n' + report.sections.join('\n'));
  for (const message of [card.text, buildKillRecoveryNotice(report)]) {
    assert.ok(message.includes(endedAt));
    assert.ok(message.includes(detectedAt));
    assert.ok(message.includes('305791 ms'));
  }
  const synthetic = await buildKillCompletionSections({ sessionInfo, statusResult: { endTime: endedAt, endTimeSource: 'observed-at' }, exitCode: 137, detectedAtMs });
  assert.equal(synthetic.endedAt, null);
  assert.equal(synthetic.detectionDelayMs, null);
  const timing = recordTerminalObservation(sessionInfo, statusResult, detectedAtMs);
  const restored = deserializeSessionInfo(serializeSessionInfo(sessionInfo));
  assert.deepEqual(recordTerminalObservation(restored, statusResult, detectedAtMs + 2000), timing);
  restored.launchAttempt++;
  const next = recordTerminalObservation(restored, {}, detectedAtMs + 3000);
  assert.equal(next.detectedAtMs, detectedAtMs + 3000);
  assert.equal(next.endedAt, null);
  for (const endTime of ['invalid', '2027-01-01T00:00:00Z']) {
    const skew = await buildKillCompletionSections({ sessionInfo, statusResult: { endTime }, exitCode: 137, detectedAtMs });
    assert.equal(skew.detectionDelayMs, null);
    assert.doesNotMatch(skew.sections.join('\n'), /delay/i);
  }
});

test('prior disk markers and CI stops cannot diagnose the replacement attempt', async t => {
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { readLogMarkerLines } = await import('../src/lib/logging/bounded-read.mjs');
  const { buildDiskDiagnosticsExtraSection } = await import('../src/lib/sessions/monitor/diagnostic-sections.mjs');
  const { buildCiStopExtraSection } = await import('../src/lib/telegram/ci-stop-telegram.mjs');
  const { buildSubscriptionBlockedExtraSection } = await import('../src/lib/sessions/monitor/diagnostic-sections.mjs');
  const { detectSubscriptionError, formatSubscriptionErrorReport } = await import('../src/lib/limits/subscription-error.mjs');
  const block = detectSubscriptionError({ tool: 'claude', errorCode: 'oauth_org_not_allowed', apiErrorStatus: 403, message: 'Your organization has disabled Claude subscription access for Claude Code' });
  const blocked = formatSubscriptionErrorReport(block, { tool: 'claude', committed: true, sessionId: 'old' }).join('\n') + '\n';
  const readFile = async () => blocked + 'new launch';
  assert.ok(await buildSubscriptionBlockedExtraSection('/mock-log', { readFile }));
  assert.equal(await buildSubscriptionBlockedExtraSection('/mock-log', { readFile, minByteOffset: Buffer.byteLength(blocked) }), '');
  const dir = await fs.mkdtemp(join(tmpdir(), 'attempt-log-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'log');
  const previous = '📊 [DISK] phase=after_clone bytes=12884901888 path=/tmp/foo size=12.0 GB\n🛑 Automation stopped [actions_disabled]: Actions disabled\n';
  const minByteOffset = Buffer.byteLength(previous);
  await fs.writeFile(path, previous + 'new launch\n');
  assert.ok(await buildDiskDiagnosticsExtraSection(path));
  assert.ok(await buildCiStopExtraSection(path));
  assert.equal(await buildDiskDiagnosticsExtraSection(path, { minByteOffset }), '');
  assert.equal(await buildCiStopExtraSection(path, { minByteOffset, onStop: assert.fail }), '');
  const current = '📊 [DISK] phase=after_agent bytes=500';
  await fs.appendFile(path, 'a'.repeat(256) + '\n' + current + '\n');
  assert.equal(await readLogMarkerLines(path, /📊/, { minByteOffset, chunkBytes: 5, maxBytes: 64 }), current);
  assert.equal(await readLogMarkerLines(path, /📊/, { minByteOffset, chunkBytes: 5, maxBytes: current.length }), '');
  assert.equal(await readLogMarkerLines(path + '-mock', /📊/, { minByteOffset, readFile: async () => previous + current }), current);
});

test('the final Telegram recovery summary collapses earlier samples but retains the prior exit', async () => {
  const { reportRecoveryLifecycle } = await import('../src/lib/sessions/recovery-lifecycle.mjs');
  const sessionInfo = { recoveryLifecycle: { kind: 'container', attempt: 5 }, recoveryContext: { diagnostics: 'Original solve / container exit: 137\nDetected at: 2026-12-28T00:00:00.000Z\nPrior sample' } };
  const text = await reportRecoveryLifecycle({ sessionName: 'test', sessionInfo, running: false, exitCode: 1 });
  assert.match(text, /This attempt exited with code 1/);
  assert.match(text, /Previous attempt.*137/);
  assert.doesNotMatch(text, /Prior sample|Detected at:/);
});

test('reusing a refused launch never exposes a reduced recovery counter to snapshots or restart', async () => {
  const { relaunchFailedInPlaceStart } = await import('../src/lib/sessions/kill/resume.start-failure.mjs');
  const { relaunchDiskRefusedRecovery } = await import('../src/lib/sessions/kill/resume.disk-retry.mjs');
  const { resolveSessionKillResumeAttempts } = await import('../src/lib/sessions/kill/policy.mjs');
  const { buildSessionForceKilledComment } = await import('../src/lib/sessions/force-killed-comment.mjs');
  for (const retry of [relaunchDiskRefusedRecovery, relaunchFailedInPlaceStart]) {
    const sessionInfo = { killRecoveryAttempts: 4, killRecoveryDiskDeferrals: 1 };
    let snapshot;
    await assert.rejects(
      retry({
        sessionName: 'old',
        sessionInfo,
        measureFree: async () => 15 * 1024 ** 3,
        failure: { exitCode: 127, description: 'command not found' },
        recover: async () => {
          snapshot = serializeSessionInfo(sessionInfo);
          throw new Error('interrupted');
        },
      }),
      /interrupted/
    );
    for (const info of [snapshot, sessionInfo]) {
      assert.equal(info.killRecoveryAttempts, 4);
      assert.equal(info.killRecoveryDiskDeferrals, 1);
    }
  }
  assert.equal(resolveSessionKillResumeAttempts({ argv: { sessionKillResumeAttempts: '1e100' } }), 5);
  assert.match(buildSessionForceKilledComment({ attempt: 4, timeoutType: 'activity', silentSeconds: 5, delayLabel: '10s' }), /Retry 4.*starting fresh/);
});

test('a worker wait without a known deadline remains truthful and expires across attempts', async () => {
  const { currentProgress } = await import('../src/lib/sessions/current-progress.mjs');
  const worker = { id: '12345678-1234-1234-1234-123456789012', at: '2026-12-29T23:42:10.000Z', wait: 'sleep' };
  const progress = currentProgress({ worker });
  assert.match(progress.header, /deadline unknown/);
  assert.doesNotMatch(progress.header, /undefined/);
  assert.equal(currentProgress({ worker, startTime: '2026-12-29T23:42:15.000Z' }).waiting, false);
});
