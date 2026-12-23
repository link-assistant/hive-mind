/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MODEL_CATALOGUE_TOOLS, getBundledModelMap, listBundledModelIds, mergeModelCatalogue } from '../src/lib/models/catalogue.mjs';
import { fetchModelsDevMetadata, normalizeCataloguePayload } from '../src/lib/models/catalogue-fetch.mjs';
import { lookupModelInfo } from '../src/lib/models/info.mjs';
import { formatModelSpec } from '../src/lib/models/catalogue-render.mjs';
import { defaultModels, mapModelForTool, resolveDefaultFallbackModel, supports1mContext, validateModelName } from '../src/models/index.mjs';
import { buildAgentCommanderToolOptions } from '../src/lib/agents/tools/agent-commander.mjs';
import { getBundledReasoningCapabilities, REASONING_EFFORT_ORDER } from '../src/lib/models/reasoning.mjs';
import { resolveCodexReasoningEffort } from '../src/lib/agents/codex/runtime/options.mjs';
import { buildOrganizationInvocation } from '../src/lib/organize/ai.mjs';

for (const tool of MODEL_CATALOGUE_TOOLS) {
  test(`${tool} accepts its default, every shipped alias, canonical ID and fallback`, () => {
    const aliases = getBundledModelMap(tool);
    const ids = listBundledModelIds(tool);
    assert.ok(ids.includes(mapModelForTool(tool, defaultModels[tool])));
    for (const [alias, id] of Object.entries(aliases)) {
      assert.equal(validateModelName(alias, tool).mappedModel, id, alias);
      // Static validation identifies the family. Execution selects its lowest advertised tier.
      const expected = tool === 'antigravity' && ids.includes(`${id}-low`) ? `${id}-low` : id;
      assert.equal(mapModelForTool(tool, alias), expected, alias);
      assert.equal(validateModelName(`${alias}[1m]`, tool).valid, supports1mContext(alias, tool), alias);
    }
    for (const id of ids) {
      assert.equal(validateModelName(id, tool).mappedModel, id, id);
      const seen = new Set([id]);
      for (let next = resolveDefaultFallbackModel(tool, id); next; next = resolveDefaultFallbackModel(tool, next)) {
        assert.ok(!seen.has(next), `fallback cycle at ${next}`);
        seen.add(next);
        assert.ok(validateModelName(next, tool).valid, next);
      }
    }
  });
}

test('every Codex ID uses only supported efforts, including persistent and budgeted ultra', () => {
  for (const model of listBundledModelIds('codex')) {
    const capabilities = getBundledReasoningCapabilities(model);
    for (const requested of REASONING_EFFORT_ORDER) {
      const think = requested === 'none' ? 'off' : requested;
      const { reasoningEffort, rolloutTokenBudget } = resolveCodexReasoningEffort({ model, think });
      if (capabilities) {
        assert.ok(capabilities.supportedReasoningEfforts.includes(reasoningEffort), model);
        if (capabilities.supportedReasoningEfforts.includes(requested)) assert.equal(reasoningEffort, requested, model);
      } else assert.equal(reasoningEffort, null, model);
      assert.equal(rolloutTokenBudget, reasoningEffort === 'ultra' ? 500000 : undefined);
    }
  }
  const model = 'gpt-6.3-astra';
  const { extraArgs } = buildAgentCommanderToolOptions({ model, think: 'persistent' }, 'codex');
  for (const arg of ['model_reasoning_effort=persistent', 'service_tier=default', 'model_context_window=272000']) assert.ok(extraArgs.includes(arg));
  assert.throws(() => buildOrganizationInvocation({ tool: 'codex', model, codexReasoningSettings: { reasoningEffort: 'persistent' }, tempDir: '/tmp/plan' }), /planning.*persistent/);
});

test('first-party capability details survive discovery and merging across tools', () => {
  const fixtures = [
    ['codex', 'codex-cli', { models: [{ slug: 'gpt-6.3-astra', context_window: 272000, max_context_window: 872000, input_modalities: ['text', 'image', 'audio'], service_tiers: [{ id: 'priority' }], supports_parallel_tool_calls: true }] }, /272K ctx.*872K max.*text\+image\+audio.*priority.*parallel tools/],
    ['gemini', 'gemini', { models: [{ name: 'models/gemini-future', inputTokenLimit: 1000000, outputTokenLimit: 64000 }] }, /1M ctx.*64K out/],
    ['claude', 'anthropic', { data: [{ id: 'claude-opus-5-5', max_input_tokens: 200000, max_tokens: 32000 }] }, /200K ctx.*32K out/],
    ['agent', 'openai', { data: [{ id: 'custom/model', context_length: 128000, top_provider: { max_completion_tokens: 16000 } }] }, /128K ctx.*16K out/],
  ];
  for (const [tool, shape, payload, expected] of fixtures) {
    const models = normalizeCataloguePayload({ shape, payload });
    const catalogue = { sources: [{ id: shape, status: 'ok', kind: 'live', models }], metadata: { [models[0].id]: { limit: { context: 1234 }, modalities: { input: ['text'] } } } };
    const merged = mergeModelCatalogue({ tool, catalogue });
    const [model] = [...merged.bundledAndLive, ...merged.liveOnly];
    assert.match(formatModelSpec(model), expected, tool);
  }
});

test('first-party prices win over earlier reseller entries for both defaults', async () => {
  const payload = {
    reseller: { models: { 'gpt-6.3-astra': { cost: { input: 1 } }, 'claude-opus-5-5': { cost: { input: 2 } } } },
    openai: { models: { 'gpt-6.3-astra': { cost: { input: 8 } } } },
    anthropic: { models: { 'claude-opus-5-5': { cost: { input: 4 } } } },
  };
  assert.equal(lookupModelInfo(payload, 'openai.gpt-6.3-astra').cost.input, 8);
  assert.equal(lookupModelInfo(payload, 'reseller/gpt-6.3-astra').cost.input, 1);
  const result = await fetchModelsDevMetadata({ fetchImpl: async () => ({ ok: true, json: async () => payload }) });
  const { metadata } = result.meta;
  assert.equal(metadata['gpt-6.3-astra'].cost.input, 8);
  assert.equal(metadata['claude-opus-5-5'].cost.input, 4);
  const merged = mergeModelCatalogue({ tool: 'codex', metadata });
  assert.equal(merged.bundledOnly.find(m => m.id === 'openai.gpt-6.3-astra').spec.cost.input, 8);
});
