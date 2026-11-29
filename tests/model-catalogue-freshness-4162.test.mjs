/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkBundledModelCatalogues } from '../scripts/model-catalogue-freshness.lib.mjs';
import { CODEX_CURRENT_MODELS, CODEX_HIDDEN_MODELS, GEMINI_CURRENT_MODELS, OPENCODE_ZEN_FREE_MODELS, QWEN_CURRENT_MODELS } from '../src/models/catalog.mjs';

const codex = CODEX_CURRENT_MODELS.map(slug => ({ slug, visibility: CODEX_HIDDEN_MODELS.includes(slug) ? 'hide' : 'list' }));
const qwen = QWEN_CURRENT_MODELS.filter(id => id !== 'coder-model')
  .map(id => `{ id: '${id}' }`)
  .join(', ');
const gemini = GEMINI_CURRENT_MODELS.map((id, index) => `export const MODEL_${index} = '${id}';`).join('\n') + `\nexport const VALID_GEMINI_MODELS = new Set([${GEMINI_CURRENT_MODELS.map((_, index) => `MODEL_${index}`).join(', ')}]);`;
const zen = ids => ({ data: ids.map(id => ({ id })) });

function mockUpstreams({ codexCatalogue = codex, zenCatalogue = zen(OPENCODE_ZEN_FREE_MODELS), qwenSource = qwen, geminiSource = gemini } = {}) {
  return async url => {
    if (url.endsWith('/models.json')) return globalThis.Response.json({ models: codexCatalogue });
    if (url === 'https://opencode.ai/zen/v1/models') return globalThis.Response.json(zenCatalogue);
    if (url.endsWith('/models.ts')) return new globalThis.Response(geminiSource);
    if (url.includes('/providers/presets/')) return new globalThis.Response(qwenSource);
    assert.fail(`Unexpected catalogue request ${url}`);
  };
}

const versions = { geminiVersion: '0.71.1', qwenVersion: '0.29.0' };

test('public catalogues agree with the bundled lists', async () => {
  assert.deepEqual(await checkBundledModelCatalogues({ ...versions, fetchImpl: mockUpstreams() }), { stale: [], errors: [], checked: 4 });
});

test('reports missing Codex IDs, changed visibility, and retired free models', async () => {
  const staleCodex = codex.map(entry => (entry.slug === 'gpt-6.2-sol' ? { slug: 'gpt-9-sol', visibility: 'list' } : { ...entry, visibility: 'list' }));
  const staleZen = zen([...OPENCODE_ZEN_FREE_MODELS.slice(1), 'new-free']);
  const { stale, errors } = await checkBundledModelCatalogues({ ...versions, fetchImpl: mockUpstreams({ codexCatalogue: staleCodex, zenCatalogue: staleZen }) });
  assert.deepEqual(errors, []);
  assert.ok(stale.some(row => row.name === 'Codex model IDs' && row.current === 'gpt-6.2-sol' && row.latest === 'gpt-9-sol'));
  assert.ok(stale.some(row => row.name === 'Codex hidden model IDs'));
  assert.ok(stale.some(row => row.name === 'OpenCode Zen free models' && row.latest === 'new-free'));
});

test('malformed upstream payloads fail instead of passing an empty check', async () => {
  const { stale, errors } = await checkBundledModelCatalogues({ ...versions, fetchImpl: mockUpstreams({ codexCatalogue: [], zenCatalogue: { data: [] }, qwenSource: '', geminiSource: '' }) });
  assert.deepEqual(stale, []);
  assert.deepEqual(
    errors.map(error => error.name),
    ['Codex', 'OpenCode Zen', 'Gemini CLI', 'Qwen Code']
  );
});
