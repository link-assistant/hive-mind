#!/usr/bin/env node
/**
 * Issue #4261 (section 1): a Claude run SIGKILLed by the container OOM killer was
 * reported as "CLAUDE execution failed with Checker: wave-1 packages show 0 lag …
 * Waiting on lint before running tests (memory cap)." — the assistant's last
 * progress note, not an error. Signal exits and assistant prose must fall back to
 * the exit/signal description.
 *
 * Run with: node --test tests/issue-4261-signal-kill-error-reason.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildToolErrorMessage, formatToolExecutionFailure, isSignalExitCode, isProseOrSignalNoise } from '../src/lib.mjs';
import { collectClaudeStreamEventFacts } from '../src/claude.stream-events.lib.mjs';

const PROSE = 'Checker: wave‑1 packages show 0 lag (44 remaining are the acknowledged majors + prettier + storybook/test). Waiting on lint before running tests (memory cap).';
const FALLBACK = 'Claude command failed with exit code 137 (SIGKILL)';

test('the reported SIGKILL shape names the signal instead of the progress note', () => {
  const message = buildToolErrorMessage({ lastMessage: PROSE, exitCode: 137, fallback: FALLBACK, toolLabel: 'Claude', assistantProse: PROSE });
  assert.equal(message, FALLBACK);
  assert.equal(formatToolExecutionFailure({ tool: 'claude', toolResult: { errorInfo: { message } } }), `CLAUDE execution failed with ${FALLBACK}`);
});

test('assistant prose is never a failure reason, whatever the exit code', () => {
  assert.equal(buildToolErrorMessage({ lastMessage: PROSE, exitCode: 1, fallback: 'Claude command failed with exit code 1', assistantProse: PROSE }), 'Claude command failed with exit code 1');
});

test('a signal exit ignores the last stdout text unless it is a known error', () => {
  for (const exitCode of [134, 137, 143]) {
    assert.equal(buildToolErrorMessage({ lastMessage: 'some trailing stdout', exitCode, fallback: 'fallback' }), 'fallback', `exit ${exitCode}`);
  }
  assert.equal(buildToolErrorMessage({ lastMessage: 'API Error: 500 Internal server error', exitCode: 137, fallback: 'fallback', lastMessageIsError: true }), 'API Error: 500 Internal server error');
});

test('SIGINT keeps the interrupt label and ordinary exits keep real error text', () => {
  assert.equal(buildToolErrorMessage({ lastMessage: '}', exitCode: 130, fallback: 'fallback', toolLabel: 'Claude' }), 'Claude command interrupted (CTRL+C)');
  assert.equal(buildToolErrorMessage({ lastMessage: PROSE, exitCode: 130, fallback: 'fallback', toolLabel: 'Claude', assistantProse: PROSE }), 'Claude command interrupted (CTRL+C)');
  assert.equal(buildToolErrorMessage({ lastMessage: 'API Error: Output blocked by content filtering policy', exitCode: 1, fallback: 'fallback', assistantProse: PROSE }), 'API Error: Output blocked by content filtering policy');
});

test('signal exit code helper', () => {
  assert.equal(isSignalExitCode(137), true);
  assert.equal(isSignalExitCode(134), true);
  assert.equal(isSignalExitCode(1), false);
  assert.equal(isSignalExitCode(128), false);
  assert.equal(isSignalExitCode(null), false);
  assert.equal(isProseOrSignalNoise({ lastMessage: 'x', exitCode: 130 }), false);
});

test('stream facts mark assistant prose but not synthetic API error messages', () => {
  const prose = collectClaudeStreamEventFacts({ type: 'assistant', message: { content: [{ type: 'text', text: PROSE }] } });
  assert.equal(prose.lastText, PROSE);
  assert.equal(prose.lastTextIsAssistantProse, true);
  const apiError = collectClaudeStreamEventFacts({ type: 'assistant', is_api_error_message: true, message: { content: [{ type: 'text', text: 'API Error: 529 overloaded' }] } });
  assert.equal(apiError.lastTextIsAssistantProse, false);
  const user = collectClaudeStreamEventFacts({ type: 'user', message: { content: [{ type: 'text', text: 'hello' }] } });
  assert.equal(user.lastTextIsAssistantProse, false);
});
