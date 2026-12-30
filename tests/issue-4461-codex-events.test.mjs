/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCodexExecJsonOutput } from '../src/lib/agents/tools/codex.mjs';

const parse = (...events) => parseCodexExecJsonOutput(events.map(event => JSON.stringify(event)).join('\n'), {}, 'gpt-5.5');

test('invalid token fields do not count as observations or hide valid aliases', () => {
  const { tokenUsage } = parse({ type: 'turn.completed', usage: { input_tokens: null, output_tokens: -2, reasoning_tokens: 0.5, cached_input_tokens: [8], cache_write_tokens: Number.MAX_SAFE_INTEGER + 1, input_tokens_details: { cached_tokens: 8, cache_creation_tokens: 0 } } });
  assert.deepEqual(tokenUsage.tokenFieldAvailability, { inputTokens: false, outputTokens: false, reasoningTokens: false, cacheReadTokens: true, cacheWriteTokens: true });
  assert.equal(tokenUsage.totalTokens, 8);
  assert.equal(tokenUsage.reasoningTokens, 0);
});

test('anonymous commands stay independent and late starts cannot erase failure evidence', () => {
  const item = { type: 'command_execution', command: 'git status', status: 'failed', exit_code: 1 };
  const completed = { type: 'item.completed', item };
  const { commandExecutions } = parse(completed, completed, { ...completed, item: { ...item, id: 'one' } }, { type: 'item.started', item: { type: 'command_execution', id: 'one', status: 'in_progress' } });
  assert.equal(commandExecutions.length, 3);
  assert.equal(commandExecutions[2].exitCode, 1);
  assert.equal(commandExecutions[2].status, 'failed');
});
