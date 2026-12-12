import { compareNumericVersions, deriveCodexFamilyAliases, traceModelResolution } from './aliases.mjs';
import { CODEX_HIDDEN_MODELS } from './catalog.mjs';
import { isFormalAiModel } from '../formal-ai-model.lib.mjs';

export const CODEX_DEFAULT_FALLBACK_CHAIN = ['gpt-6.1-terra', 'openai.gpt-6.1-terra', 'gpt-5.6-terra', 'openai.gpt-5.6-terra', 'gpt-5.5', 'openai.gpt-5.5', 'gpt-6-luna', 'openai.gpt-6-luna', 'gpt-5.4', 'openai.gpt-5.4', 'gpt-5.2', 'gpt-5.6-luna', 'openai.gpt-5.6-luna', 'gpt-5.5-mini', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'gpt-5.2-codex', 'gpt-5.5-nano', 'gpt-5.4-nano'];

const CODEX_SOL_PATTERN = /^(?:(openai)[/.])?gpt-(\d+(?:[.-]\d+)*)-sol$/i;
export const codexVersionSpelling = model => model.toLowerCase().replace(/^((?:[\w.-]+\/|openai\.)?gpt-)(\d+(?:[.-]\d+)*)(-[a-z][a-z0-9.-]*)$/u, (_, prefix, version, suffix) => prefix + version.replaceAll('-', '.') + suffix);
export const codexVersionMatches = (model, ids) => ids.filter(id => codexVersionSpelling(id) === codexVersionSpelling(model));
export const findCodexModelId = (model, ids) => {
  const exact = ids.find(id => id.toLowerCase() === model.toLowerCase());
  if (exact) return exact;
  const matching = codexVersionMatches(model, ids);
  return matching.length === 1 ? matching[0] : null;
};

/** The newest Sol ID advertised by a Codex catalogue, without a bundled allowlist. */
export const selectLatestCodexSolModel = (models = []) =>
  [...new Set(Array.isArray(models) ? models.filter(model => typeof model === 'string') : [])]
    .map(model => ({ model, match: model.match(CODEX_SOL_PATTERN) }))
    .filter(candidate => candidate.match)
    .sort((left, right) => compareNumericVersions(right.match[2].replaceAll('-', '.'), left.match[2].replaceAll('-', '.')) || Number(Boolean(left.match[1])) - Number(Boolean(right.match[1])))[0]?.model ?? null;

const eligibleProviderIds = models => (models ?? []).filter(({ id, visibility }) => visibility !== 'hide' && !CODEX_HIDDEN_MODELS.includes(id) && !isFormalAiModel(id)).map(({ id }) => id);
const preferredProviderId = ids => selectLatestCodexSolModel(ids) ?? CODEX_DEFAULT_FALLBACK_CHAIN.find(id => ids.includes(id)) ?? ids[0] ?? null;

export function selectConfiguredCodexDefault({ model, models }) {
  const configured = isFormalAiModel(model) ? null : model;
  if (models === null) return configured;
  const advertised = models.map(({ id }) => id);
  return (configured && findCodexModelId(configured, advertised)) ?? preferredProviderId(eligibleProviderIds(models));
}

export function selectConfiguredCodexFallback({ models }, model, previousModels, fallbackChain) {
  const tried = new Set([model, ...previousModels].filter(Boolean).map(codexVersionSpelling));
  const eligible = eligibleProviderIds(models).filter(id => !tried.has(codexVersionSpelling(id)));
  for (let current = model; Object.hasOwn(fallbackChain, current);) {
    const candidate = fallbackChain[current];
    const advertised = findCodexModelId(candidate, eligible);
    if (advertised) return advertised;
    current = candidate;
  }
  return preferredProviderId(eligible);
}

function resolveProviderAlias(model, ids) {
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
