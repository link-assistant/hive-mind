import { createRequire } from 'node:module';
import { CODEX_CURRENT_MODELS, CODEX_HIDDEN_MODELS, GEMINI_CURRENT_MODELS, OPENCODE_ZEN_FREE_MODELS, QWEN_CURRENT_MODELS, codexModels } from '../src/models/catalog.mjs';

const require = createRequire(import.meta.url);
const codexRecipe = require('../src/native-codex/recipe.json');
const raw = 'https://raw.githubusercontent.com';
const catalogueFile = 'src/models/catalog.mjs';
const qwenPresets = ['alibaba-coding-plan', 'alibaba-token-plan', 'qwencloud-standard'];

const readUpstream = async (fetchImpl, url, format = 'text') => {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response[format]();
    } catch (error) {
      if (attempt === 3) throw new Error(`${url}: ${error.message}`, { cause: error });
      await new Promise(resolve => setTimeout(resolve, attempt * 250));
    }
  }
};

const nonemptyIds = (entries, field) => {
  if (!Array.isArray(entries) || !entries.length || entries.some(entry => typeof entry?.[field] !== 'string' || !entry[field].trim())) throw new Error(`Upstream catalogue must contain a nonempty array of ${field}s`);
  return entries.map(entry => entry[field]);
};

const compareIds = (name, bundled, upstream) => {
  const missing = [...new Set(upstream)].filter(id => !bundled.includes(id)).sort();
  const removed = [...new Set(bundled)].filter(id => !upstream.includes(id)).sort();
  return missing.length || removed.length ? [{ name, location: catalogueFile, current: removed.length ? removed.join(', ') : '(missing entries)', latest: missing.length ? missing.join(', ') : '(remove retired entries)', policy: 'upstream model catalogue' }] : [];
};

export function compareCodexCatalogue(models) {
  const ids = nonemptyIds(models, 'slug');
  if (models.some(model => !['list', 'hide'].includes(model.visibility))) throw new Error('Unrecognized Codex model visibility');
  return [
    ...compareIds('Codex model IDs', CODEX_CURRENT_MODELS, ids),
    ...compareIds(
      'Codex hidden model IDs',
      CODEX_HIDDEN_MODELS,
      models.filter(model => model.visibility === 'hide').map(model => model.slug)
    ),
    ...compareIds(
      'Codex selectable model IDs',
      ids.filter(id => codexModels[id] === id),
      ids
    ),
  ];
}

function geminiIds(source) {
  const valid = source.match(/\bVALID_GEMINI_MODELS\s*=\s*new Set\(\[([\s\S]*?)\]\)/u)?.[1];
  if (!valid) throw new Error('Gemini source omitted VALID_GEMINI_MODELS');
  const declarations = new Map([...source.matchAll(/^export (?:let|const) (\w+) =\s*(?:'([^']+)'|(\w+));/gmu)].map(([, key, literal, reference]) => [key, { literal, reference }]));
  function valueOf(key, visited = new Set()) {
    const entry = declarations.get(key);
    if (!entry || visited.has(key)) throw new Error(`Cannot resolve Gemini model constant ${key}`);
    visited.add(key);
    return entry.literal ?? valueOf(entry.reference, visited);
  }
  return valid
    .split(',')
    .map(key => key.trim())
    .filter(Boolean)
    .map(key => valueOf(key))
    .filter(id => id !== 'none' && !id.endsWith('-customtools'));
}

/** Compare curated public model lists without making account or inference requests. */
export async function checkBundledModelCatalogues({ geminiVersion, qwenVersion, fetchImpl = globalThis.fetch } = {}) {
  const checks = [
    ['Codex', async () => compareCodexCatalogue((await readUpstream(fetchImpl, `${raw}/openai/codex/${codexRecipe.upstreamCommit}/codex-rs/models-manager/models.json`, 'json')).models)],
    [
      'OpenCode Zen',
      async () => {
        const catalogue = await readUpstream(fetchImpl, 'https://opencode.ai/zen/v1/models', 'json');
        const free = nonemptyIds(catalogue.data, 'id').filter(id => id === 'big-pickle' || id.endsWith('-free'));
        if (!free.length) throw new Error('OpenCode Zen returned no free models');
        return compareIds('OpenCode Zen free models', OPENCODE_ZEN_FREE_MODELS, free);
      },
    ],
  ];
  if (geminiVersion) checks.push(['Gemini CLI', async () => compareIds('Gemini CLI visible model IDs', GEMINI_CURRENT_MODELS, geminiIds(await readUpstream(fetchImpl, `${raw}/google-gemini/gemini-cli/v${geminiVersion}/packages/core/src/config/models.ts`)))]);
  if (qwenVersion)
    checks.push([
      'Qwen Code',
      async () => {
        const sources = await Promise.all(qwenPresets.map(preset => readUpstream(fetchImpl, `${raw}/QwenLM/qwen-code/v${qwenVersion}/packages/core/src/providers/presets/${preset}.ts`)));
        const models = sources.map((source, index) => {
          const ids = [...source.matchAll(/\bid:\s*'(qwen\d+(?:\.\d+)?-(?:max|plus|flash|coder-plus|coder-next))'/gu)].map(match => match[1]);
          if (!ids.length) throw new Error(`Qwen Code ${qwenPresets[index]} preset omitted Qwen family models`);
          return ids;
        });
        return compareIds('Qwen Code model families', QWEN_CURRENT_MODELS, ['coder-model', ...models.flat()]);
      },
    ]);

  const results = await Promise.allSettled(checks.map(([, check]) => check()));
  const stale = [],
    errors = [];
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') stale.push(...result.value);
    else errors.push({ name: checks[index][0], location: catalogueFile, error: result.reason.message });
  }
  return { stale, errors, checked: checks.length };
}
