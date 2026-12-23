/**
 * @hive-mind-test-suite default,pr-essential
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { planIncidentBatch } from '../src/hive-manager/task/lib/incident-batch.mjs';
import { buildSubscriptionBlockedExtraSection } from '../src/lib/sessions/monitor/index.mjs';
import { buildCodexProcessFailure } from '../src/lib/agents/codex/runtime/process-exit.mjs';
import { summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';
import { classifyTaskFailure } from '../src/lib/cli/tasks/failure-signature.mjs';

const error = 'Error: thread/resume: thread/resume failed: failed to list thread history: thread-store internal error: failed to open thread history database: failed to open thread history DB at /private/thread_history_1.sqlite: error returned from database: (code: 26) file is not a database (code -32603)';
const log = '[2026-12-19T02:48:20.201Z] [STDERR] ' + error;
const attempt = { exitCode: 1 };

test('failed resume reaches the incident signature and a safe, actionable solver error', () => {
  const evidence = summarizeTaskEvidence({ available: true, text: log + '\n❌ AI session failed (tool_failure)' }, attempt);
  assert.equal(evidence.signature, 'codex-thread-history-notadb');
  const { message } = buildCodexProcessFailure({ exitCode: 1, stderrError: error });
  assert.match(message, /file is not a database/);
  assert.match(message, /quarantine/i);
  assert.doesNotMatch(message, /private/);
  assert.equal(classifyTaskFailure(attempt, '❌ ' + message), evidence.signature);
  assert.equal(classifyTaskFailure(attempt, log.replace('(code: 26) file is not a database', '(code: 11) database disk image is malformed')), 'codex-thread-history-corrupt');
});

test('projection warnings, quoted tool output and unrelated failures are not fatal history errors', () => {
  assert.equal(classifyTaskFailure(attempt, 'Codex thread history thread_history_1.sqlite is invalid (file is not a database (SQLite 26)). Quarantined the database and sidecars.\n❌ Authentication error'), 'authentication');
  assert.equal(classifyTaskFailure({ exitCode: 0 }, log), undefined);
  for (const text of ['WARN failed to project durable rollout: failed to access thread history: (code: 26) file is not a database', JSON.stringify({ text: log }), 'Error: thread/resume: database is locked', 'Error: other.sqlite: (code: 26) file is not a database']) {
    assert.equal(classifyTaskFailure(attempt, text), undefined);
  }
});

test('batch incidents and failed Codex notifications show recovery instructions without the private path', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-incident-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const logPath = path.join(directory, 'attempt.log');
  await fs.writeFile(logPath, log + '\n');
  const uuid = '43560000-0000-4000-a000-000000000001';
  const task = { uuid, logPath, status: 'executed', exitCode: 1, startTime: '2026-12-19T02:45:00Z', endTime: '2026-12-19T02:49:00Z', options: { isolated: 'docker' } };
  const { entries } = await planIncidentBatch([task], { selection: { attempts: [{ uuid, attempt: 1 }] } });
  const section = (expectedTool, failed) => buildSubscriptionBlockedExtraSection(logPath, { outcome: { failed }, expectedTool });
  for (const text of [entries[0].report.body, await section('codex', true)]) {
    assert.match(text, /file is not a database.*quarantine/);
    assert.doesNotMatch(text, /private/);
  }
  assert.equal(await section('codex', false), '');
  assert.equal(await section('claude', true), '');
});
