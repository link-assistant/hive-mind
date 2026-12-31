import { codexVersionSpelling, compareNumericVersions, deriveCodexFamilyAliases, findCodexModelId, traceModelResolution } from './aliases.mjs';
import { CODEX_HIDDEN_MODELS, defaultModels } from './catalog.mjs';
import { isFormalAiModel } from '../lib/formal-ai/model.mjs';

export const CODEX_DEFAULT_FALLBACK_CHAIN = ['gpt-6.1-terra', 'openai.gpt-6.1-terra', 'gpt-5.6-terra', 'openai.gpt-5.6-terra', 'gpt-5.5', 'openai.gpt-5.5', 'gpt-6-luna', 'openai.gpt-6-luna', 'gpt-5.4', 'openai.gpt-5.4', 'gpt-5.2', 'gpt-5.6-luna', 'openai.gpt-5.6-luna', 'gpt-5.5-mini', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'gpt-5.2-codex', 'gpt-5.5-nano', 'gpt-5.4-nano'];

const CODEX_ASTRA_PATTERN = /^(?:(openai)[/.])?gpt-(\d+(?:[.-]\d+)*)-astra$/i;
const CODEX_SOL_PATTERN = /^(?:(openai)[/.])?gpt-(\d+(?:[.-]\d+)*)-sol$/i;

/** The newest matching ID advertised by a Codex catalogue, without a bundled allowlist. */
const latestFamilyModel = (models, pattern) =>
  [...new Set(Array.isArray(models) ? models.filter(model => typeof model === 'string') : [])]
    .map(model => ({ model, match: model.match(pattern) }))
    .filter(candidate => candidate.match)
    .sort((left, right) => compareNumericVersions(right.match[2], left.match[2]) || Number(Boolean(left.match[1])) - Number(Boolean(right.match[1])))[0]?.model ?? null;

export const selectLatestCodexSolModel = models => latestFamilyModel(models, CODEX_SOL_PATTERN);

// Older Astra previews predate the change in pricing. Keep Sol as the
// compatibility default on those CLIs and preserve the advertised spelling.
export const isPreferredCodexModel = model => {
  const match = model?.match(CODEX_ASTRA_PATTERN);
  return Boolean(match && compareNumericVersions(match[2], defaultModels.codex.match(CODEX_ASTRA_PATTERN)[2]) >= 0);
};

export function selectCodexDefault(ids, configured) {
  const astra = latestFamilyModel(ids, CODEX_ASTRA_PATTERN);
  if (isPreferredCodexModel(astra)) return astra;
  const advertised = configured && !isFormalAiModel(configured) && findCodexModelId(configured, ids);
  if (advertised) return advertised;
  const sol = selectLatestCodexSolModel(ids);
  if (sol) return sol;
  for (const candidate of CODEX_DEFAULT_FALLBACK_CHAIN) {
    const advertised = findCodexModelId(candidate, ids) ?? (candidate.startsWith('gpt-') && findCodexModelId(`openai/${candidate}`, ids));
    if (advertised) return advertised;
  }
  return astra;
}

const eligibleProviderIds = models => (models ?? []).filter(({ id, visibility }) => visibility !== 'hide' && !CODEX_HIDDEN_MODELS.includes(id) && !isFormalAiModel(id)).map(({ id }) => id);
const preferredProviderId = (ids, configured) => selectCodexDefault(ids, configured) ?? ids[0] ?? null;

export function selectConfiguredCodexDefault({ model, models }) {
  const configured = isFormalAiModel(model) ? null : model;
  if (models === null) return configured;
  return preferredProviderId(eligibleProviderIds(models), configured);
}

export function selectConfiguredCodexFallback({ models }, model, previousModels, fallbackChain) {
  const tried = new Set([model, ...previousModels].filter(Boolean).map(codexVersionSpelling));
  const eligible = eligibleProviderIds(models).filter(id => !tried.has(codexVersionSpelling(id)));
  const visited = new Set();
  for (let current = model; Object.hasOwn(fallbackChain, current) && !visited.has(current);) {
    visited.add(current);
    const candidate = fallbackChain[current];
    const advertised = findCodexModelId(candidate, eligible);
    if (advertised) return advertised;
    current = candidate;
  }
  return preferredProviderId(eligible);
}

export function resolveProviderAlias(model, ids) {
  const normalized = model.toLowerCase();
  const prefix = normalized.match(/^openai[/.]/)?.[0] ?? '';
  const alias = normalized.slice(prefix.length);
  const aliases = deriveCodexFamilyAliases(ids.map(codexVersionSpelling));
  if (!Object.hasOwn(aliases, alias)) return null;
  const exact = findCodexModelId(`${prefix}${aliases[alias]}`, ids);
  if (exact || prefix) return exact;
  const qualified = ids.filter(id => codexVersionSpelling(id).replace(/^openai[/.]/, '') === aliases[alias]);
  return qualified.length === 1 ? qualified[0] : null;
}

export function validateConfiguredCodexModel(model, provider, bundledModel) {
  const useDefault = typeof model === 'string' && model.toLowerCase() === 'default';
  const ids = (provider.models ?? []).map(entry => entry.id);
  let selected;
  if (useDefault) selected = selectConfiguredCodexDefault(provider);
  else if (typeof model === 'string') {
    selected = findCodexModelId(model, ids) ?? resolveProviderAlias(model, ids) ?? (bundledModel ? findCodexModelId(bundledModel, ids) : null);
    if (provider.models === null && model.toLowerCase() === provider.model?.toLowerCase()) selected = provider.model;
  }
  traceModelResolution('configured Codex provider model', { model, selected: selected ?? null, catalogueAvailable: provider.models !== null });
  if (selected) {
    const warning = useDefault && provider.models === null ? `Configured Codex provider catalogue is unavailable. Using the configured model "${selected}".` : undefined;
    return { valid: true, mappedModel: selected, has1mSuffix: false, source: 'configured-provider', ...(warning && { warning }) };
  }
  if (provider.models === null) return { valid: false, message: 'Could not verify the model because the configured Codex provider’s /models endpoint is unavailable. Check the provider URL and credentials in Codex config.toml.' };
  if (useDefault) return { valid: false, message: 'The configured Codex provider did not advertise a default model. Check its /models catalogue and the model in Codex config.toml.' };
  return { valid: false, message: `Model "${model}" is not advertised by the configured Codex provider.${ids.length ? ` Available models include ${ids.join(', ')}.` : ' The provider catalogue is empty.'}` };
}
