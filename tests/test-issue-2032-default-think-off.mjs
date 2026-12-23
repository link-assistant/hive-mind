#!/usr/bin/env node
/**
 * @hive-mind-test-suite default
 */

import assert from 'node:assert/strict';

const { parseArguments } = await import('../src/lib/cli/solve/config.mjs');
const { resolveThinkingSettings, setClaudeVersion } = await import('../src/lib/agents/tools/claude.mjs');
const { getClaudeEnv } = await import('../src/lib/config/config.mjs');
const { resolveCodexReasoningEffort } = await import('../src/lib/agents/codex/runtime/options.mjs');

const issueUrl = 'https://github.com/link-assistant/hive-mind/issues/2032';

const parse = async args => {
  const originalArgv = process.argv;
  process.argv = ['node', 'solve.mjs', issueUrl, ...args];
  try {
    return await parseArguments();
  } finally {
    process.argv = originalArgv;
  }
};

const omitted = await parse(['--tool', 'agent', '--model', 'nemotron-3-super-free']);
assert.equal(omitted.think, 'default', 'omitting --think must normalize to the same internal value as --think default');

const explicit = await parse(['--tool', 'agent', '--model', 'nemotron-3-super-free', '--think', 'medium']);
assert.equal(explicit.think, 'medium', 'an explicit thinking level must override the default policy');

const explicitBudget = await parse(['--tool', 'codex', '--model', 'gpt-5.5', '--thinking-budget', '16000']);
assert.equal(explicitBudget.think, 'default', 'an explicit thinking budget must not be overridden by the default policy');
assert.equal(resolveCodexReasoningEffort(explicitBudget).reasoningEffort, 'medium');

assert.deepEqual(resolveCodexReasoningEffort({ ...omitted, model: 'gpt-6-sol' }), {
  reasoningEffort: 'none',
  source: 'default',
});

setClaudeVersion('2.1.12');
const resolvedClaude = await resolveThinkingSettings(omitted, async () => {});
assert.equal(resolvedClaude.thinkLevel, 'off');
assert.equal(resolvedClaude.thinkingBudget, 0);

const legacyClaudeEnv = getClaudeEnv({ model: 'haiku', thinkLevel: omitted.think, thinkingBudget: resolvedClaude.thinkingBudget });
assert.equal(legacyClaudeEnv.MAX_THINKING_TOKENS, '0');

const adaptiveClaudeEnv = getClaudeEnv({ model: 'sonnet', thinkLevel: omitted.think, thinkingBudget: resolvedClaude.thinkingBudget });
assert.equal(adaptiveClaudeEnv.CLAUDE_CODE_EFFORT_LEVEL, 'low', 'adaptive-only Claude models must use their lowest supported effort when thinking cannot be disabled');
assert.equal(adaptiveClaudeEnv.MAX_THINKING_TOKENS, undefined);

console.log('Issue #2032 default thinking-off regression tests passed.');
