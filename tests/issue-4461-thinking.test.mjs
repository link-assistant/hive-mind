/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeThinkLevel } from '../src/lib/agents/think-level.mjs';
import { getThinkingPromptInstruction } from '../src/lib/agents/thinking-prompt.mjs';
import { effectiveThinking, recordThinking } from '../src/lib/agents/effective-thinking.mjs';
import { resolveCodexReasoningEffort } from '../src/lib/agents/codex/runtime/options.mjs';
import { getModelReasoningCapabilities } from '../src/lib/models/reasoning.mjs';

test('unrepresentable effort inputs and fractional delegation caps cannot silently change cost', () => {
  for (const think of [Infinity, NaN, '9'.repeat(320), '9'.repeat(320) + '%']) assert.throws(() => normalizeThinkLevel(think), /Invalid --think/u);
  for (const rolloutTokenBudget of [NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1, -1, 0]) {
    assert.throws(() => resolveCodexReasoningEffort({ think: 'ultra', rolloutTokenBudget }), /rollout-token-budget/u);
  }
  assert.equal(resolveCodexReasoningEffort({ think: 'ultra', model: 'gpt-5.5', rolloutTokenBudget: 0 }).reasoningEffort, 'xhigh');
});

test('unusable provider catalogues retain bundled capabilities and explicit retry observations', () => {
  const options = { tool: 'codex', model: 'gpt-5.5', think: 'ultra', _codexProvider: { models: {} }, _thinking: {} };
  assert.equal(effectiveThinking(options), 'xhigh');
  assert.equal(getModelReasoningCapabilities('constructor'), null);
  assert.equal(getModelReasoningCapabilities('gpt-5.5', { sources: [null] }).source, 'bundled');
  recordThinking({ ...options }, null);
  assert.equal(effectiveThinking(options), null);
  recordThinking(options, 'none');
  assert.equal(effectiveThinking(options), 'off');
});

test('a prompt hint must be a declared level on a tool without a structured budget', () => {
  const argv = { model: 'anthropic/claude-3-haiku', think: 'constructor', _thinking: {} };
  assert.equal(getThinkingPromptInstruction({ tool: 'agent', argv }), undefined);
  assert.equal(argv._thinking.level, null);
  argv.think = 'high';
  assert.equal(typeof getThinkingPromptInstruction({ tool: 'agent', argv }), 'string');
  assert.equal(argv._thinking.level, 'high (prompt hint)');
  assert.equal(getThinkingPromptInstruction({ tool: 'codex', argv }), undefined);
  assert.equal(argv._thinking.level, null);
});
