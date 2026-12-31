/**
 * @hive-mind-test-suite default,pr-essential
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectTaskEvidence, groupTaskFailures, inspectTasks, planIncidentBatch } from '../src/hive-manager/index.mjs';

const uuid = 'ecb20164-8b9f-4373-be62-1a2071d7aa7b';
const session = '6c41f37e-b240-45ae-89d4-8030e9cd8ce4';
const other = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const error = 'Failed to acquire lock for database write';
const warning = { code: 'LAUNCH_PERSISTENCE_FAILED', uuid, containerName: session, running: false, error };
const reason = JSON.stringify(warning);
const execution = {
  uuid,
  status: 'executed',
  exitCode: 137,
  exitReason: 'signal (SIGKILL; cause unknown)',
  options: { isolated: 'docker', isolationMode: 'detached', sessionName: session, launchPending: true },
  command: 'gate=/tmp/hive-mind-disk-baseline-session; while [ ! -e "$gate" ]; do sleep 0.1; done; exec solve private-argument',
  startTime: '2026-12-23T13:58:17.603Z',
  endTime: '2026-12-23T13:59:48.084Z',
};
const failure = { uuid: session, session, status: 'launch-failed', exitCode: null, exitReason: reason, endTime: '2026-12-23T14:00:18.242Z', options: { isolated: 'docker' } };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'manager-launch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH, HIVE_MIND_STATE_DIR: dir, START_APP_FOLDER: dir, HIVE_MIND_NO_SENTRY: 'true' };
  const event = (sessionName, reason) => JSON.stringify({ type: 'complete', sessionName, status: 'launch-failed', reason, ts: failure.endTime });
  writeFileSync(join(dir, 'sessions-events.jsonl'), [event(session, reason), event(other, 'Docker mount backing failed private-path')].join('\n'));
  const logPath = join(dir, 'attempt.log');
  writeFileSync(logPath, 'Container created\n');
  writeFileSync(join(dir, 'list'), JSON.stringify({ executions: [{ ...execution, logPath }] }));
  writeFileSync(join(dir, '$'), '#!/bin/sh\ncat "$START_APP_FOLDER/list"\n', { mode: 0o700 });
  const run = (...args) => JSON.parse(execFileSync('bash', ['src/hive-manager/cli.sh', 'tasks', ...args], { env, encoding: 'utf8' }));
  return { dir, run, report: (...args) => run('report', ...args) };
}

test('count a stopped launch once, alongside a distinct pre-container failure', { timeout: 15000 }, t => {
  const { report, run } = fixture(t);
  const { counts, failures } = report();
  assert.equal(counts.failed, 2);
  assert.deepEqual(
    failures.map(f => f.id),
    [uuid, other]
  );
  assert.equal(failures[0].reason, reason);
  assert.equal(failures[0].exitCode, 137);
  assert.equal(run('list', '--output-format', 'json').count, 2);
  const { groups } = report('--group', '--by-signature');
  assert.equal(groups.length, 2);
  assert.match(groups[0].kind, /persistence.*post-start/i);
  assert.equal(groups[0].signature, 'launch-persistence-failed');
  assert.equal(groups[1].signature, 'docker-mount-backing');
  assert.equal(groups[1].kind, 'Launch failure (pre-container)');
});

test('both IDs resolve to the same evidence and publishable incident, including an unreleased gate', { timeout: 15000 }, t => {
  const { report } = fixture(t);
  const collected = report('--collect', uuid);
  assert.equal(collected.evidence.zeroTurns, true);
  assert.equal(collected.evidence.taskNeverStarted, true);
  assert.deepEqual(collected.evidence.launchFailure, warning);
  assert.deepEqual(report('--collect', session), collected);
  const preview = report('--incident', uuid);
  assert.deepEqual(report('--incident', session), preview);
  assert.ok(preview.body.includes(reason));
  assert.match(preview.body, /start gate.*task never started/i);
  assert.match(preview.body, /container exit code 137/i);
  assert.doesNotMatch(preview.body, /Signal-range|SIGKILL|private-argument/);
  const standalone = report('--incident', other);
  assert.match(standalone.body, /Launch failure \(pre-container\)/);
  assert.doesNotMatch(standalone.body, /Exit code null|private-path/);
});

test('join by the error UUID, keep retries independent and discard arbitrary publication fields', async () => {
  const tasks = [
    { ...execution, options: { isolated: 'docker', sessionName: 'retry' }, status: 'executed', exitCode: 0, attempt: { number: 2, startedAt: '2026-12-24T00:00:00Z' }, attemptHistory: [{ number: 1, sessionName: session, exitCode: 137, endTime: execution.endTime }] },
    { ...failure, exitReason: JSON.stringify({ ...warning, extra: 'private-path' }) },
  ];
  const summary = inspectTasks(tasks);
  assert.equal(summary.counts.succeeded, 1);
  assert.equal(summary.counts.failed, 0);
  assert.equal(summary.failures.length, 1);
  assert.equal(summary.failures[0].attempt, 1);
  assert.match(groupTaskFailures(tasks).groups[0].kind, /persistence/i);
  const { entries } = await planIncidentBatch(tasks, { selection: { attempts: [{ uuid, attempt: 1 }] } });
  assert.equal(entries[0].laterSucceeded, true);
  assert.ok(entries[0].report.body.includes(reason));
  assert.doesNotMatch(JSON.stringify(entries), /private-path|Signal-range/);
  const { evidence } = await collectTaskEvidence([failure], { uuid: session });
  assert.deepEqual(evidence.launchFailure, warning);
  assert.equal(evidence.available, false);
  assert.equal(evidence.zeroTurns, undefined);
});

test('a timed gate or observed solver turns prevent a false never-started claim', async t => {
  const { dir } = fixture(t);
  const logPath = join(dir, 'attempt.log');
  const collect = command => collectTaskEvidence([{ ...execution, command, logPath, options: { isolated: 'docker' } }, failure], { uuid });
  const timed = await collect('gate=/tmp/hive-mind-disk-baseline-session; while [ "$i" -lt 300 ]; do sleep 0.1; done; exec solve');
  assert.equal(timed.evidence.zeroTurns, true);
  assert.equal(timed.evidence.taskNeverStarted, undefined);
  writeFileSync(logPath, '{"type":"turn.started"}\n');
  const active = await collect(execution.command);
  assert.equal(active.evidence.turns, 1);
  assert.equal(active.evidence.taskNeverStarted, undefined);
  assert.equal(active.evidence.zeroTurns, false);
});

test('session-only persistence incidents preserve the launch error without inventing log or exit evidence', { timeout: 15000 }, t => {
  const { dir, report } = fixture(t);
  writeFileSync(join(dir, 'list'), JSON.stringify({ executions: [] }));
  const preview = report('--incident', session);
  assert.ok(preview.body.includes(reason));
  assert.match(preview.body, /Launch persistence failure \(post-start\)/);
  assert.doesNotMatch(preview.body, /exit code|turns=|task never started/i);
  const collected = report('--collect', session);
  assert.equal(collected.exitCode, null);
  assert.equal(collected.evidence.available, false);
  assert.deepEqual(collected.evidence.launchFailure, warning);
});

test('match a unique nested session when a warning lacks the execution UUID and distinguish stopped from live launches', () => {
  const pending = { ...execution, status: 'executing', exitCode: null, endTime: null };
  const failed = { ...failure, exitReason: JSON.stringify({ code: warning.code, running: false, error }) };
  const summary = inspectTasks([pending, failed]);
  assert.equal(summary.counts.failed, 1);
  assert.equal(summary.failures[0].id, uuid);
  assert.equal(summary.failures[0].finishedAt, failure.endTime);
  const live = [pending, { ...failure, exitReason: JSON.stringify({ ...warning, running: true }) }];
  assert.equal(inspectTasks(live).counts.running, 1);
  assert.deepEqual(groupTaskFailures(live).groups, []);
  assert.equal(groupTaskFailures([execution]).groups[0].kind, 'Signal-range exit code');
});

test('a reused name never transfers a failed launch to a different execution or a newer attempt', async () => {
  const { mergeLaunchFailures } = await import('../src/hive-manager/task/lib/launch-failures.mjs');
  const pending = { ...execution, status: 'executing', exitCode: null, endTime: null };
  const old = { ...failure, uuid: other, exitReason: JSON.stringify({ ...warning, uuid: undefined }) };
  const rows = mergeLaunchFailures([pending, old]);
  assert.equal(rows[0].status, 'executing');
  assert.equal(rows[1].uuid, other);
  const retried = { ...pending, attempt: { number: 2, startedAt: '2026-12-24T00:00:00Z' }, attemptHistory: [{ number: 1, sessionName: session }] };
  const [uncertain] = mergeLaunchFailures([retried, { ...failure, endTime: null }]);
  assert.equal(uncertain.status, 'executing');
  assert.equal(uncertain.launchAttribution, 'unconfirmed');
  const separate = mergeLaunchFailures([old, { ...old, uuid }]);
  assert.deepEqual(
    separate.map(row => row.uuid),
    [other, uuid]
  );
});

test('journal joins exclude invalid identifiers and contradictory delivery sessions', async () => {
  const { recordSession, sessionEvidence } = await import('../src/hive-manager/task/lib/session-evidence.mjs');
  const records = new Map();
  recordSession(records, { executionUuid: [uuid], completionDelivery: 'confirmed' });
  assert.equal(records.size, 0);
  recordSession(records, { executionUuid: uuid, sessionId: session, completionDelivery: 'verify' });
  recordSession(records, { executionUuid: uuid, sessionId: other, completionDelivery: 'confirmed' }, true);
  assert.equal(records.get(uuid).completionDelivery, 'verify');
  recordSession(records, { executionUuid: uuid, sessionId: session, completionDelivery: 'confirmed' }, true);
  assert.equal(records.get(uuid).completionDelivery, 'confirmed');
  const row = sessionEvidence({ sessionId: [session], memoryReports: [{ number: -1 }, { number: 1, kills: -1, peak: 20, observedAt: ['2026-12-01'], outcome: ['completed successfully'] }] });
  assert.deepEqual(row, { memoryReports: [{ number: 1, peak: 20 }] });
});
