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
