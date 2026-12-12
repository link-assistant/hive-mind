#!/usr/bin/env node
/**
 * Issue #4261 (section 2 and 12.4): an earlier `tsc` heap abort quoted inside a
 * Claude tool_result was reported as the session's death ("the V8 runtime hit
 * its own heap limit … invisible to cgroup OOM counters"), next to a container
 * that reported `OOMKilled = true` and 5 cgroup OOM kills. The quoted line was
 * the start of the `"content":` field, not the fatal error. The phase was the
 * later log upload, and the single `executing` marker was called a heartbeat.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { findAgentSignalExit, findFatalMemoryMarker, isQuotedToolOutputLine } from '../src/child-exit.lib.mjs';
import { describeKillCause, KILL_CAUSE_OUT_OF_MEMORY } from '../src/session-kill-diagnostics.lib.mjs';
import { describeSolveProgressForDiagnostics, emitSolveProgress, resetSolveProgressForTests, startSolveProgressHeartbeat, stopSolveProgressHeartbeat } from '../src/solve-progress.lib.mjs';

const at = minute => `[2026-12-09T${minute}.000Z]`;
// The shape of the reported log (`failure-667779fa.log`, lines 14217 and 22490).
const QUOTED_TOOL_RESULT = `${at('14:45:29')} [INFO]         "content": "packages/recruiting-dsl typecheck$ tsc -p tsconfig.json --noEmit\\napps/api typecheck: <--- Last few GCs --->\\napps/api typecheck: FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory\\napps/api typecheck: Failed\\nExit status 134",`;
const REPORTED_LOG = [`${at('14:36:55')} [STDOUT] [HIVE-MIND SOLVE] {"phase":"executing","since":"2026-12-09T14:36:55.801Z","at":"2026-12-09T14:36:55.802Z"}`, QUOTED_TOOL_RESULT, `${at('14:45:29')} [INFO]         "is_error": false`, `${at('15:06:08')} [INFO] Killed`, `${at('15:06:08')} [ERROR] ❌ Claude command failed with exit code 137 (SIGKILL)`, `${at('15:06:56')} [STDOUT] [HIVE-MIND SOLVE] {"phase":"uploading-log","since":"2026-12-09T15:06:56.881Z","at":"2026-12-09T15:06:56.881Z"}`, `${at('15:07:59')} [ERROR] Critical error (CLAUDE execution failed with Claude command failed with exit code 137 (SIGKILL))`].join('\n');

test('a heap abort quoted inside a tool_result is not the session death', () => {
  assert.equal(isQuotedToolOutputLine(QUOTED_TOOL_RESULT), true);
  assert.equal(findFatalMemoryMarker(REPORTED_LOG), null);
  const quoted = findFatalMemoryMarker(REPORTED_LOG, { includeQuoted: true });
  assert.equal(quoted.quoted, true);
  assert.equal(quoted.id, 'v8-ineffective-mark-compacts');
  // The quoted line is the fatal sub-line itself, not the start of `"content":`.
  assert.equal(quoted.line, 'apps/api typecheck: FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory');
});

test('the marker is taken from the last abort block and quotes its FATAL line', () => {
  const log = ['FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory (an older abort)', ...Array.from({ length: 100 }, (_, i) => `work ${i}`), '<--- Last few GCs --->', '[123:0x55] 1000 ms: Mark-Compact 2040.1 (2051.3) -> 2039.8 (2052.3) MB', 'FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory', ' 1: 0xb7c3e0 node::Abort() [node]'].join('\n');
  const marker = findFatalMemoryMarker(log);
  assert.equal(marker.id, 'v8-ineffective-mark-compacts');
  assert.equal(marker.line, 'FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory');
  assert.equal(marker.quoted, undefined);
  // A real Windows path is not mistaken for an escaped newline.
  assert.equal(isQuotedToolOutputLine('FATAL ERROR: Reached heap limit at C:\\node\\bin'), false);
});

test('the agent CLI kill inside a solve exit 1 is found with its phase window', () => {
  const kill = findAgentSignalExit(REPORTED_LOG);
  assert.equal(kill.tool, 'Claude');
  assert.equal(kill.exitCode, 137);
  assert.equal(kill.signal, 'SIGKILL');
  assert.ok(REPORTED_LOG.slice(0, kill.phaseEndOffset).endsWith('(SIGKILL)\n'));
  assert.equal(findAgentSignalExit('nothing to see'), null);
});

test('the reported shape is diagnosed as a container OOM, without contradictions', () => {
  const diagnosis = describeKillCause({ logText: REPORTED_LOG, oomKilled: true, exitCode: 1, reportedCgroupMemory: { oomKills: 5, oomEvents: 26, limitBytes: 3113851904 } });
  assert.equal(diagnosis.cause, KILL_CAUSE_OUT_OF_MEMORY);
  assert.equal(diagnosis.fatalMemoryMarker, null);
  assert.match(diagnosis.summary, /^out of memory — the container hit its cgroup memory limit and the OOM killer terminated 5 process\(es\); the Claude CLI was killed by SIGKILL \(exit code 137\)$/);
  assert.doesNotMatch(diagnosis.summary, /heap limit|"content"/);
  assert.ok(!diagnosis.evidence.some(line => /invisible to/.test(line)), diagnosis.evidence.join('\n'));
  // The phase is the one the agent was killed in, not the later log upload.
  assert.match(diagnosis.lastPhase, /phase `executing`/);
  assert.match(diagnosis.lastPhase, /no heartbeat since the phase started/);
  assert.ok(diagnosis.evidence.some(line => /Claude CLI was killed by SIGKILL \(exit code 137\); `solve` kept running/.test(line)));
});

test('a real runtime abort next to cgroup OOM kills is not called invisible to them', () => {
  const log = 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';
  const both = describeKillCause({ logText: log, oomKilled: true, exitCode: 1, reportedCgroupMemory: { oomKills: 2 } });
  assert.ok(both.evidence.some(line => /ALSO reports OOM kills/.test(line)));
  assert.doesNotMatch(both.summary, /its own heap limit, not the machine's/);
  // Without any container evidence the self-abort explanation is unchanged.
  const alone = describeKillCause({ logText: log, oomKilled: false, exitCode: 134 });
  assert.match(alone.summary, /hit its own heap limit, not the machine's/);
  assert.ok(alone.evidence.some(line => /invisible to `docker inspect`/.test(line)));
});

test('the executing marker is a heartbeat only once it is re-emitted', async () => {
  assert.match(describeSolveProgressForDiagnostics({ phase: 'executing', since: '2026-12-09T15:11:49.252Z', at: '2026-12-09T15:11:49.253Z' }), /no heartbeat since the phase started/);
  assert.match(describeSolveProgressForDiagnostics({ phase: 'executing', since: '2026-12-09T15:11:49.252Z', at: '2026-12-09T17:56:49.000Z' }), /last heartbeat 2026-12-09T17:56:49\.000Z/);

  resetSolveProgressForTests();
  const lines = [];
  emitSolveProgress({ phase: 'executing', since: '2026-12-09T15:11:49.252Z' }, { write: line => lines.push(line) });
  const beats = [];
  let snapshots = 0;
  startSolveProgressHeartbeat({ intervalMs: 5, emit: event => beats.push({ ...event, at: new Date().toISOString() }), onBeat: () => snapshots++ });
  await new Promise(resolve => setTimeout(resolve, 40));
  stopSolveProgressHeartbeat();
  assert.ok(beats.length >= 2, `expected heartbeats, got ${beats.length}`);
  assert.ok(beats.every(beat => beat.phase === 'executing' && beat.since === '2026-12-09T15:11:49.252Z'));
  assert.ok(snapshots >= 1);
  const count = beats.length;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(beats.length, count, 'heartbeat stops');
  resetSolveProgressForTests();
});
