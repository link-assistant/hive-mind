/**
 * @hive-mind-test-suite default
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCodexProcessFailure } from '../src/codex.process-exit.lib.mjs';
import { summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';
import { classifyTaskFailure } from '../src/task-failure-signature.lib.mjs';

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
  assert.equal(classifyTaskFailure({ exitCode: 0 }, log), undefined);
  for (const text of ['WARN failed to project durable rollout: failed to access thread history: (code: 26) file is not a database', JSON.stringify({ text: log }), 'Error: thread/resume: database is locked', 'Error: other.sqlite: (code: 26) file is not a database']) {
    assert.equal(classifyTaskFailure(attempt, text), undefined);
  }
});
