/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { normalizeAndValidateThink } from '../src/lib/cli/solve/config.mjs';
import { effectiveThinking, recordThinking } from '../src/lib/agents/effective-thinking.mjs';
import { agentModels, antigravityModels, claudeModels, codexModels, geminiModels, opencodeModels, qwenModels } from '../src/models/catalog.mjs';
import { buildModelInfoString } from '../src/models/index.mjs';
import { resolveCodexReasoningEffort } from '../src/lib/agents/codex/runtime/options.mjs';
import { getClaudeEnv } from '../src/lib/config/config.mjs';

const report = args => {
  const argv = { ...args };
  normalizeAndValidateThink(argv);
  return buildModelInfoString({ requestedModel: argv.model, tool: argv.tool, thinkingInfo: effectiveThinking(argv, 'off (disabled)') })
    .split('\n')
    .find(line => line.includes('Thinking level:'));
};
const cases = [
  // tool, model, default, minimum
  ['codex', 'astra', 'low', 'low'],
  ['codex', 'gpt-6-sol', 'off', 'off'],
  ['claude', 'opus', 'auto', 'low'],
  ['claude', 'sonnet', 'auto', 'low'],
  ['claude', 'fable', 'auto', 'low'],
  ['claude', 'haiku', 'off', 'off'],
  ['antigravity', 'hydrogen', 'low', 'low'],
  ['antigravity', 'gemini-4-hydrogen-high', 'high', 'high'],
  ...['opencode', 'agent', 'qwen', 'gemini'].map(tool => [tool, undefined, null, null]),
];
for (const [tool, model, expected, minimum] of cases) {
  const line = level => (level ? `- Thinking level: ${level}` : undefined);
  const args = { tool, model };
  for (const think of [undefined, 'default']) assert.equal(report({ ...args, think }), line(expected), tool + ' ' + model);
  for (const think of ['minimum', 'off', '0']) assert.equal(report({ ...args, think }), line(minimum));
  assert.equal(report({ ...args, thinkingBudget: 0 }), line(minimum));
  if (expected === 'auto') assert.equal(report({ ...args, think: 'auto' }), line('auto'));
  else assert.throws(() => report({ ...args, think: 'auto' }), /auto is not supported/);
}
const future = { tool: 'codex', model: 'future', _codexProvider: { models: [{ id: 'future', supportedReasoningEfforts: ['high', 'auto', 'minimal'] }] } };
for (const think of [undefined, 'default', 'auto']) assert.equal(report({ ...future, think }), '- Thinking level: auto');
assert.equal(report({ ...future, think: 'minimum' }), '- Thinking level: minimal');
assert.throws(() => resolveCodexReasoningEffort({ think: 'minimum' }, { capabilities: { supportedReasoningEfforts: ['auto'] } }), /minimum/);
assert.equal(report({ tool: 'codex', model: 'astra', thinkingBudget: 16000 }), '- Thinking level: medium');
assert.equal(report({ tool: 'codex', model: 'gpt-5.5', think: 'ultra' }), '- Thinking level: xhigh');
assert.equal(getClaudeEnv({ model: 'opus', thinkLevel: 'minimum' }).CLAUDE_CODE_EFFORT_LEVEL, 'low');
assert.equal(getClaudeEnv({ model: 'opus', thinkLevel: 'default' }).CLAUDE_CODE_EFFORT_LEVEL, undefined);
const run = { tool: 'codex', model: 'astra', _thinking: {} };
recordThinking(run, 'low');
recordThinking({ ...run, model: 'gpt-6-sol' }, 'none');
assert.equal(report(run), '- Thinking level: off');
recordThinking(run, null);
assert.equal(report(run), undefined);

// Exercise every bundled alias and direct ID, including provider-only models.
const models = { agent: agentModels, antigravity: antigravityModels, claude: claudeModels, codex: codexModels, gemini: geminiModels, opencode: opencodeModels, qwen: qwenModels };
for (const [tool, aliases] of Object.entries(models)) {
  for (const model of new Set([...Object.keys(aliases), ...Object.values(aliases)])) {
    const args = { tool, model };
    const omitted = report(args);
    assert.equal(omitted, report({ ...args, think: 'default' }), tool + ' ' + model);
    if (omitted === '- Thinking level: auto') assert.equal(report({ ...args, think: 'auto' }), omitted);
    else assert.throws(() => report({ ...args, think: 'auto' }), /auto is not supported/);
    if (tool === 'codex' && !omitted) assert.throws(() => report({ ...args, think: 'minimum' }), /minimum/);
    else assert.notEqual(report({ ...args, think: 'minimum' }), '- Thinking level: auto');
  }
}
