/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readGeminiModelIds, readQwenModelIds } from '../src/lib/models/public-model-inventories.mjs';
import { checkBundledModelCatalogues } from '../scripts/lib/model-catalogue-freshness.mjs';
import { fetchPublishedCliCatalogue, fetchPublicProviderCatalogue } from '../src/lib/models/catalogue-fetch.mjs';
import { AGENT_PROVIDER_MODEL_OVERLAYS } from '../src/lib/agents/model-overlay.mjs';
import { AGENT_MODELS, OPENCODE_MODELS, CODEX_CURRENT_MODELS, CODEX_HIDDEN_MODELS, GEMINI_CURRENT_MODELS, OPENCODE_ZEN_FREE_MODELS, QWEN_CURRENT_MODELS, claudeModels, defaultModels } from '../src/models/catalog.mjs';

const codex = CODEX_CURRENT_MODELS.map(slug => ({ slug, visibility: CODEX_HIDDEN_MODELS.includes(slug) ? 'hide' : 'list' }));
const qwenEntries = QWEN_CURRENT_MODELS.filter(id => id !== 'coder-model')
  .map(id => `{ id: '${id}' }`)
  .join(', ');
const qwen = `const FIXTURE_MODELS: ModelSpec[] = [${qwenEntries}\n];`;
const gemini = GEMINI_CURRENT_MODELS.map((id, index) => `export const MODEL_${index} = '${id}';`).join('\n') + `\nexport const VALID_GEMINI_MODELS = new Set([${GEMINI_CURRENT_MODELS.map((_, index) => `MODEL_${index}`).join(', ')}]);`;
const zen = ids => ({ data: ids.map(id => ({ id, cost: { text: { input: { price: 0 }, output: { price: 0 } } } })) });
const claude = `| Claude API ID | ${['fable', 'opus', 'sonnet', 'haiku'].map(family => `\`${claudeModels[family]}\``).join(' | ')} |`;
const claudeConfig = '| **`best`** | Uses the same model as `opus` |';
const agentDefault = AGENT_PROVIDER_MODEL_OVERLAYS[defaultModels.agent];
const kiloDefault = { id: agentDefault.id, context_length: agentDefault.limit.context, top_provider: { max_completion_tokens: agentDefault.limit.output }, pricing: { prompt: '0', completion: '0.0' }, supported_parameters: ['tools'] };

function mockUpstreams({ codexCatalogue = codex, zenCatalogue = zen(OPENCODE_ZEN_FREE_MODELS), qwenSource = qwen, geminiSource = gemini, claudeOverview = claude, kiloCatalogue = [kiloDefault] } = {}) {
  return async url => {
    if (url.endsWith('/models.json')) return globalThis.Response.json({ models: codexCatalogue });
    if (url === 'https://opencode.ai/zen/v1/models') return globalThis.Response.json(zenCatalogue);
    if (url.endsWith('/models/overview.md')) return new globalThis.Response(claudeOverview);
    if (url.endsWith('/model-config.md')) return new globalThis.Response(claudeConfig);
    if (url === 'https://api.kilo.ai/api/gateway/models') return globalThis.Response.json({ data: kiloCatalogue });
    if (url.endsWith('/models.ts')) return new globalThis.Response(geminiSource);
    if (url.includes('/providers/presets/')) return new globalThis.Response(qwenSource);
    assert.fail(`Unexpected catalogue request ${url}`);
  };
}

const versions = { geminiVersion: '0.71.1', qwenVersion: '0.29.0' };

test('public catalogues agree with the bundled lists', async () => {
  assert.deepEqual(await checkBundledModelCatalogues({ ...versions, fetchImpl: mockUpstreams() }), { stale: [], errors: [], checked: 6 });
});

test('freshness checks flag newly advertised reasoning levels even when IDs stay the same', async () => {
  const codexCatalogue = codex.map(entry => (entry.slug === 'gpt-6.3-astra' ? { ...entry, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'future' }] } : entry));
  const result = await checkBundledModelCatalogues({ ...versions, fetchImpl: mockUpstreams({ codexCatalogue }) });
  assert.deepEqual(result.errors, []);
  assert.equal(result.stale.length, 1);
  assert.match(result.stale[0].name, /gpt-6\.3-astra/);
  assert.match(result.stale[0].latest, /future/);
});

test('runtime discovery reads the installed CLI release and public tool catalogues', async () => {
  const found = await fetchPublishedCliCatalogue({
    tool: 'qwen',
    run: async (command, args) => {
      assert.equal(command, 'qwen');
      assert.deepEqual(args, ['--version']);
      return { stdout: '1.23.4\n' };
    },
    fetchImpl: async (url, options) => {
      assert.match(url, /QwenLM\/qwen-code\/v1\.23\.4\/packages\/core\/src\/providers\/presets\//u);
      assert.equal(options.headers, undefined);
      return new globalThis.Response("const MODELS: ModelSpec[] = [{ id: 'future-model' }\n];");
    },
  });
  assert.equal(found.status, 'ok');
  assert.deepEqual(
    found.models.map(model => model.id),
    ['coder-model', 'future-model']
  );
  const zen = await fetchPublicProviderCatalogue({ sourceId: 'opencode-zen', fetchImpl: mockUpstreams({ zenCatalogue: { data: [{ id: 'new-model', last_updated: '2026-12-06' }] } }) });
  assert.deepEqual(zen.models, [{ id: 'opencode/new-model', label: null, updatedAt: '2026-12-06' }]);
});

test('reports missing Codex IDs, changed visibility, and retired free models', async () => {
  const staleCodex = codex.map(entry => (entry.slug === 'gpt-6.2-sol' ? { slug: 'gpt-9-sol', visibility: 'list' } : { ...entry, visibility: 'list' }));
  const staleZen = zen([...OPENCODE_ZEN_FREE_MODELS, 'new-model']);
  staleZen.data[0].cost.text.output.price = 1;
  const { stale, errors } = await checkBundledModelCatalogues({ ...versions, fetchImpl: mockUpstreams({ codexCatalogue: staleCodex, zenCatalogue: staleZen }) });
  assert.deepEqual(errors, []);
  assert.ok(stale.some(row => row.name === 'Codex model IDs' && row.current === 'gpt-6.2-sol' && row.latest === 'gpt-9-sol'));
  assert.ok(stale.some(row => row.name === 'Codex hidden model IDs'));
  assert.ok(stale.some(row => row.name === 'OpenCode Zen free models' && row.current === OPENCODE_ZEN_FREE_MODELS[0] && row.latest === 'new-model'));
});

test('reports stale Claude aliases and an Agent default that stopped being free', async () => {
  const fetchImpl = mockUpstreams({ claudeOverview: claude.replace(claudeModels.fable, 'claude-fable-99'), kiloCatalogue: [{ ...kiloDefault, pricing: { prompt: '0.01', completion: '0' } }] });
  const { stale, errors } = await checkBundledModelCatalogues({ ...versions, fetchImpl });
  assert.deepEqual(errors, []);
  assert.ok(stale.some(row => row.name === 'Claude fable alias' && row.latest === 'claude-fable-99'));
  assert.ok(stale.some(row => row.name === defaultModels.agent && row.latest === 'unavailable as a free tool-capable model'));
});

test('malformed upstream payloads fail instead of passing an empty check', async () => {
  const { stale, errors } = await checkBundledModelCatalogues({ ...versions, fetchImpl: mockUpstreams({ codexCatalogue: [], zenCatalogue: { data: [] }, qwenSource: '', geminiSource: '', claudeOverview: '', kiloCatalogue: [] }) });
  assert.deepEqual(stale, []);
  assert.deepEqual(
    errors.map(error => error.name),
    ['Codex', 'OpenCode Zen', 'Anthropic', 'Kilo Gateway', 'Gemini CLI', 'Qwen Code']
  );
});

test('both tool catalogues include the December 30 Zen addition without changing defaults', () => {
  assert.ok(OPENCODE_ZEN_FREE_MODELS.includes('crux-alpha-free'));
  for (const models of [AGENT_MODELS, OPENCODE_MODELS]) {
    for (const id of OPENCODE_ZEN_FREE_MODELS) {
      assert.equal(models[id], 'opencode/' + id);
      assert.equal(models['opencode/' + id], 'opencode/' + id);
    }
  }
  assert.equal(defaultModels.opencode, 'big-pickle');
});

test('published inventories reject missing presets and empty or cyclic Gemini catalogues', () => {
  for (const sources of [[], [qwen, qwen], Array(3), [qwen, qwen, qwen, qwen]]) assert.throws(() => readQwenModelIds(sources), /Qwen/);
  const valid = 'export const VALID_GEMINI_MODELS = new Set([A]);';
  assert.throws(() => readGeminiModelIds("export const A = 'none';\n" + valid), /Gemini/);
  assert.throws(() => readGeminiModelIds('export const A = B;\nexport const B = A;\n' + valid), /Cannot resolve Gemini/);
  assert.throws(() => readGeminiModelIds("export const A = 'a';\nexport const A = 'b';\n" + valid), /Gemini/);
});

test('published Gemini aliases resolve without recursive calls', () => {
  const chain = Array.from({ length: 4000 }, (_, index) => 'export const A' + index + ' = A' + (index + 1) + ';').join('\n');
  const source = chain + "\nexport const A4000 = 'gemini-fixture';\nexport const VALID_GEMINI_MODELS = new Set([A0, A1]);";
  assert.deepEqual(readGeminiModelIds(source), ['gemini-fixture', 'gemini-fixture']);
});
