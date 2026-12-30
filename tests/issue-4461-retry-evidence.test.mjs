/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getTerminalEventCompletionHealth } from '../src/lib/agents/tools/runtime/run-health.mjs';
import { isRetryProgressEvent } from '../src/lib/agents/tools/runtime/retry-progress.mjs';

test('only observed positive integer terminal event counts can complete active work', () => {
  for (const eventCounts of [Object.create({ result: 1 }), { result: '0' }, { result: -1 }, { result: true }, { result: Infinity }, null]) {
    assert.equal(getTerminalEventCompletionHealth({ hadActivity: true, eventCounts }).incompleteSession, true);
  }
  assert.equal(getTerminalEventCompletionHealth({ hadActivity: true, eventCounts: { result: 1 } }).healthy, true);
});

test('disk diagnostics are sanitized before truncation and remain supporting evidence', () => {
  const token = 'ghp_' + 'S'.repeat(36);
  const health = getTerminalEventCompletionHealth({ hadActivity: true, eventCounts: { result: 1 }, diskEvidenceTexts: [{ source: token, text: 'ENOSPC ' + 'x'.repeat(270) + ' ' + token }, null] });
  assert.equal(health.healthy, true);
  assert.equal(health.diskEvidence.length, 1);
  assert.doesNotMatch(JSON.stringify(health.diskEvidence), /ghp_S/);
});

test('failed and empty work cannot replenish a continuous outage budget', () => {
  for (const [tool, event] of [
    ['codex', { type: 'item.completed', item: { type: 'agent_message', status: 'failed', text: 'failed work' } }],
    ['codex', { type: 'item.completed', item: { type: 'mcp_tool_call', status: 'completed', result: { isError: true } } }],
    ['claude', { type: 'assistant', message: { content: [{ type: 'tool_use' }] } }],
    ['qwen', { type: 'assistant', message: { content: [{ type: 'text', text: 'failed', is_error: true }] } }],
    ['opencode', { type: 'tool_use', id: true }],
    ['agent', { type: 'tool_use', part: { callID: 'tool', state: { status: 'error' } } }],
    ['antigravity', { event: 'step_update', step_update: { step_type: 'agent_response', state: 'ERROR', text_delta: 'failed' } }],
    ['antigravity', { event: 'step_update', step_update: { state: 'DONE', tool_info: {} } }],
    ['gemini', { type: 'message', role: 'assistant', status: 'cancelled', content: 'stopped' }],
  ])
    assert.equal(isRetryProgressEvent(tool, event), false, tool);
  assert.equal(isRetryProgressEvent('antigravity', { event: 'step_update', step_update: { state: 'DONE', tool_info: { name: 'write_file' } } }), true);
  assert.equal(isRetryProgressEvent('opencode', { type: 'tool_use', part: { callID: 'tool', state: { status: 'completed' } } }), true);
});

import { classifyRetryableError, createTransientRetryBudget, describeClassificationEvidence, retryTransientFailure, waitWithCountdown } from '../src/lib/agents/tools/runtime/retry.mjs';
import { markShutdownInProgress, resetShutdownStateForTests } from '../src/lib/runtime/interruptible-sleep.mjs';

function configure(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const key = 'HIVE_MIND_' + name;
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = String(value);
  }
}

test('the actual network wait fits the evaluated deadline', async t => {
  configure(t, { NETWORK_RETRY_MAX_DELAY_MS: 7 });
  const waits = [];
  const argv = { model: 'gpt-6.1-sol' };
  assert.equal(await retryTransientFailure({ tool: 'codex', retryableError: classifyRetryableError('ECONNRESET'), argv, sessionId: 'current', log: async () => {}, budget: createTransientRetryBudget({ now: () => 0, deadlineAtMs: 1000 }), retryCount: 0, waitForRetryDelay: async ms => waits.push(ms) }), true);
  assert.deepEqual(waits, [7]);
  assert.equal(argv.resume, 'current');
});
test('interrupted long waits leave no countdown behind', async t => {
  let timers = 0;
  t.mock.method(globalThis, 'setInterval', () => ++timers);
  t.mock.method(globalThis, 'clearInterval', () => --timers);
  t.after(resetShutdownStateForTests);
  markShutdownInProgress();
  await assert.rejects(waitWithCountdown(90000, assert.fail), { name: 'AbortError' });
  assert.equal(timers, 0);
});
test('invalid budgets, clocks and attempts cannot authorize retry', () => {
  for (const bad of [NaN, Infinity, -1]) {
    for (const options of [{ budgetMs: bad }, { deadlineAtMs: bad }, { now: () => bad }]) {
      const budget = createTransientRetryBudget(options);
      assert.equal(budget.evaluate().allowed, false);
    }
    for (const input of [{ retryCount: bad }, { maxRetries: bad }, { initialDelayMs: bad }, { maxDelayMs: bad }]) assert.equal(createTransientRetryBudget().evaluate(input).allowed, false);
  }
  let clock = 100;
  const budget = createTransientRetryBudget({ now: () => clock, budgetMs: 100 });
  budget.grant();
  clock = 190;
  assert.equal(budget.evaluate({ initialDelayMs: 11 }).allowed, false);
  clock = 120;
  assert.equal(budget.evaluate({ initialDelayMs: 11 }).allowed, false);
});
test('invalid configuration falls back safely, preserving explicit zero counts', async t => {
  configure(t, { MAX_GIT_RETRIES: -2, MAX_GITHUB_TRANSIENT_RETRIES: 0, TRANSIENT_ERROR_RETRY_BUDGET_MS: -1, RETRY_BACKOFF_MULTIPLIER: 0.5, INITIAL_AUTH_FAILURE_RETRY_DELAY_MS: 2147483648 });
  const notices = [];
  t.mock.method(console, 'warn', line => notices.push(line));
  const { retryLimits, networkAttemptLimit } = await import('../src/lib/runtime/errors/retry-config.mjs?invalid-4461');
  assert.equal(networkAttemptLimit('maxGitRetries'), Infinity);
  assert.equal(networkAttemptLimit('maxGitHubTransientRetries'), 0);
  assert.equal(retryLimits.transientErrorRetryBudgetMs, 43200000);
  assert.equal(retryLimits.initialAuthFailureRetryDelayMs, 60000);
  assert.equal(retryLimits.retryBackoffMultiplier, 2);
  assert.equal(notices.length, 4);
});
test('HTTP status requires a distinct prefix and classification evidence hides tokens', () => {
  assert.equal(classifyRetryableError('HTTP/1.1 502').isRetryable, true);
  assert.equal(classifyRetryableError('postcode 502').isRetryable, false);
  assert.equal(classifyRetryableError('API error: 5030').isRetryable, false);
  const token = 'ghp_' + 'A'.repeat(36);
  assert.doesNotMatch(describeClassificationEvidence('HTTP 502 ' + token, token), /ghp_A/);
});
test('unreadable provider errors remain terminal', () => {
  for (const value of [
    Symbol('bad'),
    {
      get cause() {
        throw new Error('bad cause');
      },
    },
    {
      get message() {
        throw new Error('bad message');
      },
    },
  ])
    assert.equal(classifyRetryableError(value).isRetryable, false);
});
