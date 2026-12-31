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
