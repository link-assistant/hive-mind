/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { describeExitSignal, describeCommandStartFailure } from '../src/lib/sessions/status.mjs';
import { failureKind } from '../src/hive-manager/task/lib/inspection.mjs';
import { classifySessionOutcome } from '../src/lib/logging/work-session-formatting.mjs';

test('ordinary high exits are distinct from infrastructure interruption, stop and OOM', () => {
  const attempt = { status: 'executed', exitCode: 255 };
  assert.equal(describeExitSignal('255'), null);
  assert.equal(classifySessionOutcome(attempt).killed, false);
  assert.equal(failureKind(attempt), 'Nonzero exit code');
  assert.equal(failureKind({ ...attempt, exitEvidence: { daemonRestart: true } }), 'Infrastructure interruption (daemon-restart)');
  assert.equal(failureKind({ ...attempt, status: 'stopped' }), 'Operator stop');
  assert.equal(describeCommandStartFailure(127).reason, 'command-not-found');
  assert.equal(describeExitSignal(143).signal, 'SIGTERM');
  assert.equal(failureKind({ exitCode: 137 }), 'Signal-range exit code');
  assert.equal(failureKind({ exitCode: 137, oomKilled: true }), 'Memory exhaustion');
});

import { finishDescription, finishEvidence } from '../src/lib/sessions/finish-evidence.mjs';
import { inspectTasks } from '../src/hive-manager/task/lib/inspection.mjs';
import { summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';

test('coincident records preserve observations, original intent and uncertainty', () => {
  const endTime = '2026-12-31T16:26:13.945Z';
  const tasks = [1, 2, 3].map(n => ({ uuid: '00000000-0000-4000-8000-00000000000' + n, status: 'executed', endTime, exitCode: 255, stopRequestedByUser: n > 1, exitEvidence: { daemonRestart: n === 1 } }));
  const { counts } = inspectTasks(tasks);
  assert.equal(counts.interrupted, 1);
  assert.equal(counts.failed, 2);
  assert.match(finishDescription(tasks[1]), /Finish time unknown.*16:26:13.*stop requested/);
  assert.equal(finishEvidence({}).confidence, 'unknown');
  assert.equal(finishEvidence({ endTime, endTimeSource: 'observed-at' }).endedAt, null);
  assert.equal(finishEvidence({ endTime, endTimeSource: 'docker-finished-at', exitCode: 0 }).endedAt, endTime);
});
test('diagnostic counts distinguish top-level turns and warnings from nested tool output', () => {
  const text = ['{"type":"turn.started"}', JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'CI/CD still running after 1h; starting anyway\n{"type":"turn.completed"}' } }), '{"type":"turn.completed"}', '⚠️  CI/CD still running after 1h; starting anyway', 'WARN codex_core::analytics failed analytics delivery', 'WARN codex_core::models model refresh timed out', 'Codex public pricing estimate unavailable: Model pricing not found for private-model', '.pre-commit-config.yaml is present, but the pre-commit tool is not installed', 'Command rejected by safety policy', 'WARNING: pip-audit missing dependency hashes', 'WARNING: pip-audit missing dependency hashes'].join('\n');
  const report = summarizeTaskEvidence({ available: true, text }, { status: 'executed', exitCode: 255 });
  assert.equal(report.completedTurns, 1);
  for (const key of ['ciWaitExpired', 'analyticsWarnings', 'modelRefreshTimeouts', 'unsupportedPricing', 'hooksUnavailable', 'safetyRejections']) assert.equal(report.providerEvidence[key], 1, key);
  assert.equal(report.providerEvidence.dependencyHashWarnings, 2);
  assert.doesNotMatch(JSON.stringify(report), /private-model/);
});

import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionStore } from '../src/lib/sessions/store.mjs';
import { monitorSessions, trackSession, resetSessionMonitorForTests, setSessionLogger, setSessionStore } from '../src/lib/sessions/monitor/index.mjs';

test('completed and removed attempts stay terminal through stale writes and startup', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'terminal-'));
  const store = createSessionStore({ dir });
  t.after(async () => {
    resetSessionMonitorForTests();
    await store.flush();
    await rm(dir, { recursive: true, force: true });
  });
  setSessionStore(store);
  const events = [];
  setSessionLogger({ event: name => events.push(name) });
  const sessionId = 'attempt';
  const stale = { sessionId, executionUuid: 'exec', launchAttempt: 1, isolationBackend: 'docker', tool: 'claude', startTime: new Date() };
  trackSession(sessionId, stale);
  await store.flush();
  const snapshot = await readFile(store.snapshotPath);
  const completed = { ...stale, completionNotifiedAt: new Date().toISOString(), completionExitCode: 255, completionStatus: 'executed' };
  trackSession(sessionId, completed);
  await monitorSessions({}, false, { onlySession: sessionId });
  await store.flush();
  assert.equal(events.filter(e => e === 'session_completed').length, 1);
  await store.persist(sessionId, stale, { confirm: true });
  assert.deepEqual(await store.load(), []);
  await writeFile(store.snapshotPath, snapshot);
  const restart = createSessionStore({ dir });
  assert.deepEqual(await restart.load(), []);
  const replacement = { ...stale, launchAttempt: 2 };
  await restart.persist(sessionId, replacement, { confirm: true });
  await restart.persist(sessionId, stale, { confirm: true });
  await restart.remove(sessionId, stale, { confirm: true });
  assert.equal((await restart.load())[0].sessionInfo.launchAttempt, 2);
  await restart.flush();
});

import { warnInterruption } from '../src/lib/sessions/monitor/terminal-progress.mjs';
import { recordTerminalObservation } from '../src/lib/sessions/monitor/kill-sections.mjs';
import { reportRecoveryLifecycle } from '../src/lib/sessions/recovery-lifecycle.mjs';

test('wrong message receipts stay pending, stale retries cannot replace newer recovery', async () => {
  const sessionInfo = { sessionId: 'oom', executionUuid: 'one', messageId: 22, chatId: 11, messageThreadId: 99, isolationBackend: 'docker' };
  const statusResult = { exitCode: 137, oomKilled: true };
  recordTerminalObservation(sessionInfo, statusResult, 10).exitCode = 137;
  const edits = [];
  const bot = {
    telegram: {
      editMessageText: async (chat, id, _, text) => {
        edits.push(text);
        return { message_id: edits.length === 1 ? 23 : id, chat: { id: chat }, message_thread_id: 99, text };
      },
    },
  };
  const receipts = [];
  const send = () => warnInterruption({ bot, sessionName: 'oom', sessionInfo, statusResult, now: () => 35, persist: () => receipts.push(sessionInfo.terminalObservation.warning.state), logEvent: () => {} });
  sessionInfo.oomEventObservedAt = new Date(1).toISOString();
  await send();
  assert.deepEqual(edits, []);
  statusResult.exitEvidence = { mainOom: true };
  await send();
  assert.equal(sessionInfo.terminalObservation.warning.state, 'pending');
  await send();
  assert.deepEqual(receipts, ['pending', 'pending', 'pending', 'confirmed']);
  assert.equal(sessionInfo.terminalObservation.warning.latencyMs, 25);
  recordTerminalObservation(sessionInfo, statusResult, 40);
  await send();
  sessionInfo.recoveryLifecycle = { kind: 'container', attempt: 2, phase: 'active' };
  await reportRecoveryLifecycle({ bot, sessionInfo, attempt: 1, phase: 'waiting' });
  assert.equal(edits.length, 2);
  assert.equal(sessionInfo.recoveryLifecycle.attempt, 2);
  assert.match(edits[0], /out of memory/);
});

import { verifyInterruptedCheckout } from '../src/hive-manager/task/cleanup-review.mjs';
test('interrupted cleanup requires one clean checkpoint matching the live PR branch and head', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'checkpoint-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sha = 'a'.repeat(40);
  const report = { exitCode: 255, prUrl: 'https://github.com/example/repo/pull/21' };
  const head = { ref: 'issue-test', sha };
  const read = async args => {
    assert.deepEqual(args, ['repos/example/repo/pulls/21']);
    return { head, state: 'open', number: 21, html_url: report.prUrl };
  };
  await writeFile(join(directory, 'workspaces'), 'tmp/gh-issue-solver-1\n');
  const inventory = 'Branch issue-test\nHEAD ' + sha + ' staged=0 unstaged=0 untracked=0\n';
  const check = () => verifyInterruptedCheckout({ directory, report, read });
  await writeFile(join(directory, 'inventory'), inventory);
  assert.equal(await check(), sha);
  head.sha = 'b'.repeat(40);
  await assert.rejects(check, /Remote/);
  head.sha = sha;
  for (const changed of [inventory + 'Stash present\n', inventory.replace('staged=0', 'staged=1'), inventory.replace('issue-test', 'other')]) {
    await writeFile(join(directory, 'inventory'), changed);
    await assert.rejects(check);
  }
});

test('a stale rename cannot confirm adoption or discard the source in a shared snapshot write', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rename-'));
  const store = createSessionStore({ dir });
  t.after(async () => {
    await store.flush();
    await rm(dir, { recursive: true, force: true });
  });
  const info = { executionUuid: 'launch', startTime: new Date(), launchAttempt: 2 };
  await store.persist('destination', info, { confirm: true });
  await store.persist('source', info, { confirm: true });
  const pending = store.persist('other', info, { confirm: true });
  const newer = store.persist('live', info, { confirm: true });
  const stale = store.persist('destination', { ...info, launchAttempt: 1 }, { confirm: true, replaceSessionName: 'source' });
  assert.deepEqual(await Promise.all([pending, newer, stale]), [true, true, false]);
  assert.deepEqual((await store.load()).map(row => row.sessionName).sort(), ['destination', 'live', 'other', 'source']);
});

test('immediate OOM warning distinguishes a fresh Docker observation from a synthesized status or earlier child event', async () => {
  const { resolveOomKilledState } = await import('../src/lib/sessions/monitor/oom.mjs');
  for (const [exitCode, prior, expected] of [
    [137, false, 1],
    [undefined, false, 0],
    [137, true, 0],
  ]) {
    const sessionInfo = { sessionId: 'worker', isolationBackend: 'docker', messageId: 2, chatId: 3, ...(prior && { oomEventObservedAt: new Date(1).toISOString() }) };
    const { statusResult } = await resolveOomKilledState('worker', sessionInfo, { oomKilled: true, exitCode }, { backendAlive: async () => false });
    recordTerminalObservation(sessionInfo, statusResult, 10).exitCode = 137;
    const edits = [];
    const bot = {
      telegram: {
        editMessageText: async (chat, id, _, text) => {
          edits.push(text);
          return { chat: { id: chat }, message_id: id, text };
        },
      },
    };
    await warnInterruption({ bot, sessionName: 'worker', sessionInfo, statusResult, now: () => 35, persist: () => {}, logEvent: () => {} });
    assert.equal(edits.length, expected);
  }
});

test('January 1 inventory shape separates historical failures from current outcomes and successful retries', () => {
  // Synthetic relationships matching the published totals. No private IDs.
  const tasks = Array.from({ length: 226 }, (_, index) => {
    const uuid = 'record-' + index;
    if (index >= 223) return { uuid, status: 'executing' };
    if (index >= 203) return { uuid, status: 'launch-failed', exitReason: 'preparation failed' };
    const exitCode = index < 187 ? 0 : 1;
    const retries = index < 12 ? 1 : index === 187 || index === 188 ? 3 : 0;
    const attemptHistory = Array.from({ length: retries }, (_, i) => ({ number: i + 1, exitCode: 137, oomKilled: true }));
    return { uuid, status: 'executed', exitCode, oomKilled: index < 14, attemptHistory };
  });
  const { counts, failures } = inspectTasks(tasks, { limit: 226 });
  assert.deepEqual(counts, { running: 3, paused: 0, succeeded: 187, failed: 36, unknown: 0 });
  assert.equal(failures.length, 54);
  assert.equal(new Set(failures.map(row => row.id)).size, 48);
  assert.equal(failures.filter(row => row.attempt).length, 20);
  const previous = failures.filter(row => row.attemptRole === 'earlier');
  assert.equal(previous.length, 18);
  assert.equal(previous.filter(row => row.latestOutcome === 'succeeded').length, 12);
  assert.ok(previous.every(row => row.memoryExhausted));
  assert.equal(failures.filter(row => row.attemptRole === 'latest').length, 2);
  const first = inspectTasks(tasks, { limit: 1 }).failures;
  assert.equal(first.length, 4);
  assert.ok(first.every(row => row.latestOutcome === 'failed' && row.id === 'record-187'));
});

test('an unconfirmed terminal edit backs off on the same card until a matching receipt', { timeout: 15000 }, async t => {
  const { watchTerminalLogSession } = await import('../src/lib/telegram/commands/telegram-terminal-watch-command.mjs');
  const edits = [];
  const pending = [];
  const telegram = {
    async editMessageText(chat, id, inline, text) {
      edits.push([chat, id, text]);
      if (edits.length === 1) return true;
      return { message_id: id, chat: { id: edits.length < 5 ? 987 : chat }, text };
    },
  };
  const watch = watchTerminalLogSession({
    bot: { telegram },
    chatId: 123,
    messageId: 456,
    sessionId: 'fixture',
    logPath: new URL('./missing-terminal-4468.log', import.meta.url),
    options: { intervalMs: 5000 },
    querySessionStatus: async () => ({ status: 'executed', exitCode: 0 }),
    isTerminalSessionStatus: () => true,
    schedule: (tick, ms) => {
      const timer = { tick, ms, unref: () => (timer.detached = true) };
      pending.push(timer);
      return timer;
    },
  });
  t.after(watch.stop);
  for (const expected of [0, 10000, 20000, 40000, 60000]) {
    const timer = pending.shift();
    assert.equal(timer?.ms, expected);
    if (expected) assert.equal(timer.detached, true);
    await timer.tick();
  }
  assert.equal(pending.length, 0);
  assert.equal(edits.length, 5);
  assert.match(edits[0][2], /Terminal watch complete/);
  for (const edit of edits) assert.deepEqual(edit, [123, 456, edits[0][2]]);
});
