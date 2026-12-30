/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { freshInterruption, toolMemoryReport } from '../src/lib/cli/solve/memory-interruption.mjs';
import { buildCodexProcessFailure } from '../src/lib/agents/codex/runtime/process-exit.mjs';
import { publishMemoryReports, reconcileToolMemory } from '../src/lib/sessions/memory-report.mjs';

const target = 'https://github.com/example/repo/pull/1';
const url = target + '#issuecomment-1';
const sample = oomKills => ({ path: '/group', version: 2, oomKills });
const errorInfo = { exitCode: 137, oomKillDelta: 1, cgroupMemory: { before: sample(1), after: sample(2) } };

test('fresh interruptions require a matching positive delta on comparable counters', () => {
  assert.ok(freshInterruption({ errorInfo }));
  for (const before of [undefined, sample(2), sample(-1), sample(0), sample('1'), sample(0.5), { ...sample(1), path: '/other' }, { ...sample(1), version: 1 }]) {
    const result = { errorInfo: { ...errorInfo, cgroupMemory: { before, after: sample(2) } } };
    assert.equal(freshInterruption(result), false);
    assert.equal(toolMemoryReport({ result }), null);
  }
  for (const oomKillDelta of [true, '1', Infinity, 2]) assert.equal(freshInterruption({ errorInfo: { ...errorInfo, oomKillDelta } }), false);
  for (const before of [sample(-1), sample(0.5), sample(Number.MAX_SAFE_INTEGER + 1)]) {
    const result = buildCodexProcessFailure({ before, after: sample(2), signal: 'SIGKILL', exitCode: 137 });
    assert.equal(result.oomKillDelta, null);
    assert.match(result.message, /unknown/);
  }
});

test('nested tool markers cannot claim more kills than the monitor observed or predate observation at the worker', () => {
  const session = { memoryReports: [{ number: 1, kills: 5, delta: 2 }] };
  const memory = { kills: 5, delta: 1, observedAt: '2026-12-28T09:00:00Z', confirmedAt: '2026-12-28T09:01:00Z' };
  const event = { phase: 'running', attempt: 1, at: '2026-12-28T09:02:00Z', memory };
  for (const invalid of [{ delta: '1' }, { delta: 3 }, { delta: 1.2 }, { confirmedAt: '2026-12-28T08:00:00Z' }, { confirmedAt: '2026-12-28T10:00:00Z' }]) {
    assert.equal(reconcileToolMemory(session, { ...event, memory: { ...memory, ...invalid } }), false);
    assert.equal(session.memoryReports[0].interrupted, undefined);
  }
  assert.ok(reconcileToolMemory(session, event));
});

test('missing creation or edit IDs cannot confirm delivery or allow another blind create', async () => {
  let calls = 0;
  const report = toolMemoryReport({
    result: { errorInfo },
    target,
    used: 0,
    post: async () => {
      calls++;
      return { ok: true };
    },
  });
  await report.send();
  await report.send();
  assert.equal(report.item.pending, true);
  assert.equal(calls, 1);
  const edited = toolMemoryReport({ result: { errorInfo }, target, used: 0, post: async (_, id) => (id ? { ok: true } : { ok: true, commentId: 1 }) });
  await edited.send();
  edited.item.stopped = true;
  await edited.send();
  assert.equal(edited.item.pending, true);
  assert.doesNotMatch(edited.item.warningBody, /No replacement/);
});

test('a failed receipt save clears on durable retry without a second post', async () => {
  const item = { number: 1, running: true };
  const session = { resolvedPullRequestUrl: target, memoryReports: [item] };
  let calls = 0;
  const publish = async () => {
    calls++;
    return { posted: true, url };
  };
  assert.equal(await publishMemoryReports(session, { publish, persist: () => !item.warningUrl }), false);
  assert.equal(item.pending, true);
  let snapshot;
  assert.ok(
    await publishMemoryReports(session, {
      publish,
      persist: () => {
        snapshot = globalThis.structuredClone(item);
      },
    })
  );
  assert.equal(calls, 1);
  assert.equal(snapshot.pending, undefined);
  assert.equal(item.pending, undefined);
});

test('attempts cannot share a warning or restart identity', async () => {
  const session = { resolvedPullRequestUrl: target, memoryReports: [{ number: 1 }, { number: 2 }] };
  assert.equal(await publishMemoryReports(session, { publish: async () => ({ posted: true, url }) }), false);
  assert.equal(session.memoryReports[1].warningUrl, undefined);
  assert.equal(session.memoryReports[1].pending, true);
});

test('a second failed warning save cannot authorize the start comment', async () => {
  const session = { resolvedPullRequestUrl: target, memoryReports: [{ number: 1, startedAt: '2026-12-28T09:01:00Z' }] };
  let calls = 0;
  const options = { publish: async () => ({ posted: true, url: target + '#issuecomment-' + ++calls }), persist: () => calls === 0 };
  assert.equal(await publishMemoryReports(session, options), false);
  assert.equal(await publishMemoryReports(session, options), false);
  assert.equal(calls, 1);
  assert.ok(await publishMemoryReports(session, { ...options, persist: () => true }));
  assert.equal(calls, 2);
});

import { buildKillCompletionSections } from '../src/lib/sessions/monitor/kill-sections.mjs';
import { classifyTaskFailure, memoryFailure } from '../src/lib/cli/tasks/failure-signature.mjs';
const attempt = { startTime: '2026-12-30T11:15:00Z', endTime: '2026-12-30T18:18:06Z', exitCode: 1, oomKilled: true, cgroupMemory: sample(1) };
const event = { phase: 'finished', decision: 'stopped', reason: 'merge_prerequisite', at: '2026-12-30T18:18:03Z' };
const progress = data => '[HIVE-MIND SOLVE] ' + JSON.stringify(data);
const interrupted = '❌ Codex command failed with exit code 137';
const report = (text, solveDecision) => buildKillCompletionSections({ sessionName: 'b3b490aa', sessionInfo: { startTime: attempt.startTime, logPath: 'fixture', solveDecision, oomEventObservedAt: '2026-12-30T11:31:40Z' }, statusResult: attempt, exitCode: 1, readFile: async () => text });

test('a later merge stop supersedes a survived child interruption and sticky cgroup flag', async () => {
  for (const marker of [event, { ...event, decision: 'incomplete', reason: undefined, mergeStop: event.reason }]) {
    const text = interrupted + '\n' + progress(marker);
    assert.equal(classifyTaskFailure(attempt, text), 'merge-prerequisite');
    assert.equal((await report(text)).deliberateStop?.reason, 'merge-prerequisite');
  }
  assert.equal((await report('[STDOUT] 🛑 Automation stopped [merge_prerequisite]: Merge prerequisites')).deliberateStop?.reason, 'merge-prerequisite');
  assert.equal((await report(interrupted, event)).deliberateStop?.reason, 'merge-prerequisite');
  assert.equal(memoryFailure(attempt), false);
  for (const kills of [2, 2, 3]) assert.equal(memoryFailure({ ...attempt, exitCode: 0, cgroupMemory: sample(kills) }), false);
});

test('a cgroup observation alone cannot restart the task, a killed child can', async () => {
  assert.equal((await report('')).childInterrupted, false);
  assert.equal((await report(interrupted)).childInterrupted, true);
  assert.equal((await report(interrupted + '\n' + progress({ phase: 'watch', at: event.at }))).childInterrupted, false);
  for (const at of ['2026-12-30T11:00:00Z', '2026-12-30T18:19:00Z']) {
    assert.equal((await report(at + ' ' + interrupted)).childInterrupted, false);
    const stale = progress({ ...event, at }) + '\n' + interrupted;
    assert.equal((await report(stale)).deliberateStop, null);
    assert.equal(classifyTaskFailure(attempt, stale), 'codex-oom');
  }
});
