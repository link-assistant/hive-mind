/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { readLaunchFailedEvents } from '../src/lib/sessions/store.mjs';
import { summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';

test('recover-queue preserves 14 IDs, repository targets and distinct options-first commands', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'preview-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const start = '[VERBOSE] /queue: SolveQueue initialized with separate tool queues';
  const lines = [start];
  for (let i = 0; i < 14; i++) {
    const url = 'https://github.com/org/r' + i + (i < 5 ? '/issues/7' : '');
    lines.push('[VERBOSE] /fix raw text: /fix —update-all-dependencies ' + url, '[VERBOSE] /queue: Enqueued: [solve-' + i + '] ' + url + ' (queued) to codex queue');
  }
  const file = join(dir, 'prev');
  await writeFile(file, lines.join('\n'));
  const current = join(dir, 'current');
  await writeFile(current, [start, lines[27].replaceAll('fix', 'solve'), lines[28].replace('solve-13', 'solve-new')].join('\n'));
  const preview = JSON.parse(execFileSync(process.execPath, ['src/hive-manager/task/recover-queue.mjs', '--previous', file, '--current', current, '--include-commands']));
  assert.equal(preview.pending.length, 14);
  assert.match(preview.pending[13].command, /^\/fix —update/);
});

test('cleanup preserves execution, failure date, and original exit', async () => {
  const log = [
    { type: 'track', sessionName: 'one', sessionInfo: { completionExitCode: 1, executionUuid: 'exec', completionStatus: 'failed', completionNotifiedAt: 'original' } },
    { type: 'complete', sessionName: 'one', ts: 'later', status: 'launch-failed', reason: 'retained-container-removed' },
    { type: 'complete', sessionName: 'two', status: 'launch-failed', reason: 'Shared tool storage preparation failed' },
  ];
  const [removed, launch] = await readLaunchFailedEvents({ fsImpl: { promises: { readFile: async () => log.map(e => JSON.stringify(e)).join('\n') } } });
  assert.deepEqual([removed.status, removed.exitCode, removed.executionUuid, removed.ts, removed.cleanupAt], ['failed', 1, 'exec', 'original', 'later']);
  assert.equal(launch.status, 'launch-failed');
});
test('short confirmed success and duplicate retry lines', () => {
  const evidence = summarizeTaskEvidence({ available: true, text: '{"type":"turn.started"}\nresponses_retry: retrying response stream\nresponses_retry: retrying response stream\n[HIVE-MIND SOLVE] {"phase":"finished","decision":"success","reason":"auto-merged"}' }, { exitCode: 0 });
  assert.equal(evidence.possibleFalseSuccess, false);
  assert.equal(evidence.providerRetries, 1);
});

import { auditSegment, auditAttempts } from '../src/hive-manager/task/lib/incident-audit.mjs';
test('bounded audit separates warnings and missing evidence from execution outcomes', async () => {
  const log = auditSegment({ available: true, bounded: true, text: 'playwright failed SECRET\nplaywright failed SECRET\nmessage is not modified\nresponses_retry: retrying response stream' }, 'worker');
  assert.deepEqual(log.observations, { tools: 1, expectedSkip: 1, transportRetry: 1 });
  assert.equal(log.repeated, 1);
  assert.doesNotMatch(JSON.stringify(log), /SECRET/);
  const { attempts } = await auditAttempts([{ uuid: 'execution', options: { sessionName: 'session' }, attemptHistory: [{ number: 1, exitCode: 1 }], exitCode: 0 }], '/nonexistent');
  assert.deepEqual(
    attempts.map(a => a.outcome),
    ['failed then recovered', 'succeeded']
  );
  assert.equal(attempts[0].coverage, 'missing or unreadable');
});

import { activeFollowers, isFollowed } from '../src/lib/docker/isolation/resume-watchers.mjs';
import { mkdir, symlink } from 'node:fs/promises';
test('bot restart keeps an existing detached watcher with a matching task log', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'watcher-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pid = join(dir, '234');
  await mkdir(join(pid, 'fd'), { recursive: true });
  await writeFile(join(pid, 'comm'), 'docker\n');
  await writeFile(join(pid, 'cmdline'), ['docker', 'logs', '-f', 'session', ''].join('\0'));
  await symlink('/logs/execution.log', join(pid, 'fd/1'));
  const watchers = await activeFollowers(dir);
  const task = { options: { isolated: 'docker', sessionName: 'session' }, logPath: '/logs/execution.log' };
  assert.equal(isFollowed(task, watchers), true);
  assert.equal(isFollowed({ ...task, logPath: '/other' }, watchers), false);
  assert.equal(isFollowed(task, new Map()), false);
});

test('wrapper exit and execution UUID survive the pre-launch journal join', async () => {
  const record = { type: 'complete', sessionName: 'wrapper', status: 'launch-failed', exitCode: 124, executionUuid: 'attempt', reason: 'Stage gate (ETIMEDOUT)' };
  const [row] = await readLaunchFailedEvents({ fsImpl: { promises: { readFile: async () => JSON.stringify(record) } } });
  assert.deepEqual([row.status, row.executionUuid, row.exitCode, row.reason], ['launch-failed', 'attempt', 124, record.reason]);
});

import { joinHistory } from '../src/hive-manager/task/health.mjs';
import { joinBot } from '../src/hive-manager/task/lib/incident-audit.mjs';
import { recordResource, resourceHealth } from '../src/lib/resources/health.mjs';
test('journal metadata joins execution without publishing raw paths or replacing exit', () => {
  const [row] = joinHistory([{ execution: 'e1', exitCode: 0 }], [{ executionUuid: 'e1', exitCode: 124, reason: 'SECRET Stage gate (ETIMEDOUT), cleanup verified, retryable true.' }]);
  assert.equal(row.exitCode, 0);
  assert.equal(row.history[0].exitCode, 124);
  assert.equal(row.history[0].stage, 'gate');
  assert.doesNotMatch(JSON.stringify(row), /SECRET/);
});
test('bot observations join only unambiguous attempts', () => {
  const attempts = [1, 2].map(attempt => ({ attempt, execution: 'uuid' }));
  joinBot({ available: true, text: 'uuid attempt 2 sendMessage failed SECRET\nuuid attempt 2 sendMessage failed SECRET\nuuid sendMessage failed\nuuid attempt 2 getUpdates accepted after 2 retries' }, attempts);
  assert.equal(attempts[0].bot, undefined);
  assert.deepEqual(attempts[1].bot[0].observations, { delivery: 1, recovered: 1 });
  assert.doesNotMatch(JSON.stringify(attempts), /SECRET/);
});
test('repeated probe failures count one outage and expose recovery', () => {
  for (const error of [new Error('SECRET'), new Error('SECRET'), null]) recordResource('host', 'df /SECRET', error, false, 100);
  const sample = resourceHealth().find(r => r.scope === 'host' && r.kind === 'filesystem');
  assert.equal(sample.failures, 2);
  assert.equal(sample.incidents, 1);
  assert.equal(sample.lastSuccess, 100);
  assert.doesNotMatch(JSON.stringify(sample), /SECRET/);
});
