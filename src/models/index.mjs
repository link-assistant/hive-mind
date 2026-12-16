#!/usr/bin/env node
import { ensureUseM } from '../use-m-bootstrap.lib.mjs';
import { fetchModelsDevApi as fetchSharedModelsDevApi } from '../model-info.lib.mjs';

/**
 * Unified models module for hive-mind
 * Single source of truth for all model data, mapping, validation, and info.
 *
 * Consolidates the former:
 * - model-mapping.lib.mjs (model data, maps, tool-model functions)
 * - model-validation.lib.mjs (validation, fuzzy matching, 1M context)
 * - model-info.lib.mjs (display names, models.dev API, PR comment helpers)
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1473
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// Check if use is already defined (when imported from solve.mjs)
// If not, fetch it (when running standalone)
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}

import { log } from '../lib.mjs';
import { parseAntigravityModelId, resolveAntigravityEffort, validateAntigravityEffort } from '../antigravity-runtime.lib.mjs';
import { FORMAL_AI_MODEL_ALIAS, FORMAL_AI_SUPPORTED_TOOLS, isFormalAiModel } from '../formal-ai-model.lib.mjs';
import { isRouterEnabled } from '../router-isolation.lib.mjs';
import { getConfiguredCodexProvider } from './codex-provider.mjs';
import { isPreferredCodexModel, resolveProviderAlias, selectCodexDefault, selectConfiguredCodexDefault, selectConfiguredCodexFallback, validateConfiguredCodexModel } from './codex-selection.mjs';

const execFileAsync = promisify(execFile);

// ─── MODEL DATA ──────────────────────────────────────────────────────────────

// Defined in a leaf module so callers that only need the identity check (the
// Formal AI sidecar lifecycle, issue #2146) do not have to import this catalogue
// and its `use-m` bootstrap. Re-exported here so the public surface is unchanged.
export { FORMAL_AI_MODEL_ALIAS, FORMAL_AI_PROVIDER_MODEL_ID, canonicalFormalAiModel, isFormalAiModel } from '../formal-ai-model.lib.mjs';
export { selectLatestCodexSolModel } from './codex-selection.mjs';

// The bundled catalogue itself lives in ./catalog.mjs (issue #2202); everything
// it exports is re-exported here, so `src/models/index.mjs` remains the single
// import site for callers. The named import is what the functions below read —
// `export *` re-exports without binding the names locally.
export * from './catalog.mjs';
import { AGENT_LEGACY_MODELS, AGENT_MODELS, agentModels, antigravityModels, CLAUDE_FAMILIES, CLAUDE_MODELS, claudeModels, CODEX_CURRENT_MODELS, CODEX_HIDDEN_MODELS, CODEX_MODEL_VARIANTS, CODEX_MODELS, defaultModels, GEMINI_LEGACY_MODELS, GEMINI_MODELS, geminiModels, MODELS_SUPPORTING_1M_CONTEXT, OPENCODE_LEGACY_MODELS, OPENCODE_MODELS, opencodeModels, QWEN_LEGACY_MODELS, QWEN_MODELS, qwenModels, resolveCodexModelId } from './catalog.mjs';
// "Latest version" aliases derived from model IDs (issue #2591).
export { clearRuntimeModelAliases, deriveClaudeFamilyAliases, deriveCodexFamilyAliases, deriveFamilyAliasesForTool, deriveQwenFamilyAliases, expandClaudeVersionShorthand, getRuntimeModelAlias, listClaudeFamilies, registerRuntimeModelAlias, traceModelResolution } from './aliases.mjs';
import { codexVersionMatches, codexVersionSpelling, deriveFamilyAliasesForTool, expandClaudeVersionShorthand, findCodexModelId, getRuntimeModelAlias, registerRuntimeModelAlias, traceModelResolution } from './aliases.mjs';

// ─── MODEL MAPPING FUNCTIONS ─────────────────────────────────────────────────

/**
 * Get the model map object for a given tool
 * @param {string} tool - The tool name (claude, agent, opencode, codex, qwen, gemini)
 * @returns {Object} The model mapping for the tool
 */
export const getModelMapForTool = tool => {
  switch (tool) {
    case 'claude':
      return claudeModels;
    case 'agent':
      return agentModels;
    case 'opencode':
      return opencodeModels;
    case 'codex':
      return CODEX_MODEL_VARIANTS;
    case 'antigravity':
      return antigravityModels;
    case 'gemini':
      return geminiModels;
    case 'qwen':
      return qwenModels;
    default:
      return claudeModels;
  }
};

/**
 * Get the default model for a given tool
 * @param {string} tool - The tool name (claude, agent, opencode, codex, qwen, gemini)
 * @returns {string} The default model alias for the tool
 */
export const getDefaultModelForTool = tool => {
  return defaultModels[tool] || defaultModels.claude;
};
let installedCodexCatalogue;
const installedCodexHiddenModels = new Set();
export const isVersionedCodexModel = model => typeof model === 'string' && /^(?:(?:[\w.-]+\/|openai\.))?gpt-\d+(?:[.-]\d+)*(?:-[a-z][a-z0-9.-]*)?$/iu.test(model);

/** Re-read the live catalogue after the CLI has been replaced. */
export const invalidateInstalledCodexModels = () => {
  installedCodexCatalogue = undefined;
  installedCodexHiddenModels.clear();
};

export const getInstalledCodexModels = async () => {
  const now = Date.now();
  if (!installedCodexCatalogue || now >= installedCodexCatalogue.expires) {
    const catalogue = { expires: now + 60_000 };
    installedCodexCatalogue = catalogue;
    catalogue.models = (async () => {
      try {
        const { stdout } = await execFileAsync(process.env.CODEX_PATH || 'codex', ['debug', 'models'], {
          encoding: 'utf8',
          maxBuffer: 10 * 1024 * 1024,
          timeout: 10_000,
        });
        const parsed = JSON.parse(stdout);
        const modelSlugs = parsed?.models?.map(model => model?.slug).filter(Boolean);
        // Issue #2591: remember which slugs Codex hides from its own picker so
        // listings show what `codex` offers, not gated or internal models.
        if (installedCodexCatalogue === catalogue) {
          installedCodexHiddenModels.clear();
          for (const model of parsed?.models ?? []) if (model?.slug && model.visibility === 'hide') installedCodexHiddenModels.add(model.slug);
        }
        traceModelResolution('codex debug models', { models: modelSlugs, hidden: [...installedCodexHiddenModels] });
        return Array.isArray(modelSlugs) ? [...new Set(modelSlugs)] : null;
      } catch {
        if (installedCodexCatalogue === catalogue) installedCodexCatalogue = undefined;
        return null;
      }
    })();
  }

  return installedCodexCatalogue.models;
};

const eligibleCodexIds = (models, options) => normalizeRuntimeModelIds(models.filter(model => model?.visibility !== 'hide')).filter(id => options.useRouter || options.availableCodexModels !== undefined || !installedCodexHiddenModels.has(id));

export const resolveRuntimeDefaultModel = async (tool, options = {}) => {
  const toolName = (tool || 'claude').toString().toLowerCase();
  const preferredDefault = defaultModels[toolName] || defaultModels.claude;

  if (toolName !== 'codex') {
    return preferredDefault;
  }

  options = { ...options, useRouter: isRouterEnabled(options) };
  const provider = await configuredCodexProviderFor(options);
  if (provider) return selectConfiguredCodexDefault(provider);
  if (!options.useRouter && options.configuredModel) return options.configuredModel;

  const availableCodexModels = options.availableCodexModels === undefined ? await discoverRuntimeModels('codex', options) : options.availableCodexModels;

  if (!Array.isArray(availableCodexModels)) {
    await (options.log ?? log)(`Codex catalogue unavailable. Using the bundled default "${preferredDefault}".`, { level: 'warn' });
    return preferredDefault;
  }

  const selected = selectCodexDefault(eligibleCodexIds(availableCodexModels, options));
  traceModelResolution('Codex default', { selected, preferredDefault, routed: options.useRouter });
  if (!isPreferredCodexModel(selected)) {
    const source = options.useRouter ? 'router catalogue' : 'installed CLI catalogue (codex debug models)';
    const fallback = selected ? `Using "${selected}".` : 'The catalogue has no configured fallback.';
    await (options.log ?? log)(`Codex default model "${preferredDefault}" is missing from the ${source}. ${fallback}`, { level: 'warn' });
  }
  return selected;
};

/**
 * Map model name to full model ID for a specific tool
 * @param {string} tool - The tool name (claude, agent, opencode, codex, qwen, gemini)
 * @param {string} model - The model name or alias
 * @returns {string} The full model ID
 */
export const mapModelForTool = (tool, model, options = {}) => {
  // An alias validation resolved against a live catalogue (issue #2591).
  const runtimeAlias = getRuntimeModelAlias(tool, model);
  if (runtimeAlias) return runtimeAlias;
  switch (tool) {
    case 'claude':
      return claudeModels[model] || model;
    case 'agent':
      return agentModels[model] || model;
    case 'opencode':
      return opencodeModels[model] || model;
    case 'codex':
      return resolveCodexModelId(model);
    case 'antigravity': {
      if (typeof model !== 'string') return model;
      if (isFormalAiModel(model)) return FORMAL_AI_MODEL_ALIAS;
      if (model.toLowerCase() === 'auto') return 'auto';
      const liveModelIds = normalizeRuntimeModelIds(options.availableModels);
      const modelIds = liveModelIds.length ? liveModelIds : Object.values(antigravityModels);
      return resolveAntigravitySelector(model, modelIds, options)?.mappedModel ?? model;
    }
    case 'gemini':
      return geminiModels[model] || model;
    case 'qwen':
      return qwenModels[model] || model;
    default:
      return model;
  }
};
/**
 * Validate if a model is compatible with a tool
 * @param {string} tool - The tool name (claude, agent, opencode, codex, qwen, gemini)
 * @param {string} model - The model name or alias
 * @returns {boolean} True if the model is compatible with the tool
 */
export const isModelCompatibleWithTool = (tool, model) => {
  if (isFormalAiModel(model)) {
    return FORMAL_AI_SUPPORTED_TOOLS.includes(tool);
  }

  const mappedModel = mapModelForTool(tool, model);

  switch (tool) {
    case 'claude':
      return mappedModel.startsWith('claude-') || mappedModel === 'opusplan';
    case 'agent':
      return mappedModel.includes('/') || Object.keys(agentModels).includes(model);
    case 'opencode':
      return mappedModel.includes('/') || Object.keys(opencodeModels).includes(model);
    case 'codex':
      return Object.hasOwn(CODEX_MODEL_VARIANTS, mappedModel) || Boolean(getRuntimeModelAlias('codex', model));
    case 'gemini':
      return Object.keys(geminiModels).includes(model) || mappedModel.startsWith('gemini-');
    case 'qwen':
      return Object.keys(qwenModels).includes(model) || mappedModel.startsWith('qwen');
    default:
      return true;
  }
};

/**
 * Get a list of valid model names for a tool
 * @param {string} tool - The tool name
 * @returns {string[]} Array of valid model names
 */
export const getValidModelsForTool = tool => {
  switch (tool) {
    case 'claude':
      return Object.keys(claudeModels);
    case 'agent':
      return Object.keys(agentModels);
    case 'opencode':
      return Object.keys(opencodeModels);
    case 'codex':
      return Object.keys(CODEX_MODEL_VARIANTS);
    case 'antigravity':
      return Object.keys(antigravityModels);
    case 'gemini':
      return Object.keys(geminiModels);
    case 'qwen':
      return Object.keys(qwenModels);
    default:
      return [];
  }
};

/**
 * The Codex names worth advertising: the family aliases and the models the Codex
 * CLI lists in its own picker (Issue #2591). Obsolete models, the `openai/` and
 * `openai.` spellings, and hidden (gated or internal) models stay accepted but
 * are not listed.
 * @param {string[]} [models] - Codex slugs; defaults to the bundled current catalogue
 * @param {string[]} [hiddenModels] - Slugs the Codex picker hides
 * @returns {string[]}
 */
export const listCodexModelNames = (models = CODEX_CURRENT_MODELS, hiddenModels = CODEX_HIDDEN_MODELS) => {
  const hidden = new Set(hiddenModels);
  const listed = [...new Set(models)].filter(model => !hidden.has(model) && !/^openai[/.]/.test(model));
  const aliases = Object.entries(deriveFamilyAliasesForTool('codex', listed)).map(([alias]) => alias);
  return [...aliases, ...listed];
};

// Primary (non-alias, non-deprecated) short names shown in CLI help descriptions
// These are the recommended model names users should see in --model help text
export const primaryModelNames = {
  claude: ['opus', 'sonnet', 'haiku', 'opusplan', 'fable', 'mythos', 'best', FORMAL_AI_MODEL_ALIAS],
  opencode: ['big-pickle', 'sonnet', 'opus', 'haiku', 'gemini', 'gpt4o', FORMAL_AI_MODEL_ALIAS],
  codex: [...listCodexModelNames(), FORMAL_AI_MODEL_ALIAS],
  agent: [defaultModels.agent, 'big-pickle', 'gpt-5-nano', FORMAL_AI_MODEL_ALIAS],
  qwen: ['qwen3-coder-plus', 'coder-model', 'max', 'plus', 'flash', FORMAL_AI_MODEL_ALIAS],
  antigravity: ['auto', 'hydrogen', 'gemini-4-hydrogen-high', 'gemini-4-neon-high', 'gemini-3.8-flash-medium'],
  gemini: ['flash', 'pro', 'flash-lite', 'auto', FORMAL_AI_MODEL_ALIAS],
};

/**
 * Build the --model CLI option description string dynamically from centralized model data.
 * @returns {string} Description like "Model to use (for claude: opus, sonnet, ...; for agent: ...)"
 */
export const buildModelOptionDescription = () => {
  const parts = Object.entries(primaryModelNames).map(([tool, names]) => `for ${tool}: ${names.join(', ')}`);
  return `Model to use (${parts.join('; ')})`;
};

/**
 * Get the primary choices for Claude model selection (used in review.mjs and task.mjs).
 * Returns short aliases plus key full model IDs for backward compatibility.
 * @returns {string[]}
 */
export const getClaudeModelChoices = () => {
  return Object.keys(claudeModels);
};

/**
 * Validate tool-model compatibility and throw descriptive error if invalid
 * @param {string} tool - The tool name
 * @param {string} model - The model name
 * @throws {Error} If the model is not compatible with the tool
 */
export const validateToolModelCompatibility = (tool, model) => {
  if (!isModelCompatibleWithTool(tool, model)) {
    const validModels = getValidModelsForTool(tool);
    const mappedModel = mapModelForTool(tool, model);

    throw new Error(`Model '${model}' (mapped to '${mappedModel}') is not compatible with --tool ${tool}.\n` + `Valid models for ${tool}: ${validModels.join(', ')}\n` + 'Hint: Different tools use different model APIs and naming conventions.');
  }
};

// ─── MODEL VALIDATION FUNCTIONS ──────────────────────────────────────────────
/**
 * Get the model map for a given tool (validation-extended version with full ID entries)
 * @param {string} tool - The tool name ('claude', 'opencode', 'codex', 'agent', 'qwen', 'gemini')
 * @returns {Object} The model mapping for the tool
 */
const getValidationModelMapForTool = tool => {
  switch (tool) {
    case 'opencode':
      return OPENCODE_MODELS;
    case 'codex':
      return CODEX_MODELS;
    case 'antigravity':
      return antigravityModels;
    case 'gemini':
      return GEMINI_MODELS;
    case 'agent':
      return AGENT_MODELS;
    case 'qwen':
      return QWEN_MODELS;
    case 'claude':
    default:
      return CLAUDE_MODELS;
  }
};

/**
 * Get the list of available model names for a tool (for display in help/error messages)
 * @param {string} tool - The tool name ('claude', 'opencode', 'codex', 'agent', 'qwen', 'gemini')
 * @returns {string[]} Array of available model short names
 */
export const getAvailableModelNames = (tool, { availableModels = null } = {}) => {
  // Issue #2591: Codex lists what the Codex CLI offers — the live catalogue when
  // one was discovered, otherwise the bundled snapshot of it.
  if (tool === 'codex') {
    const live = normalizeRuntimeModelIds(availableModels);
    return [...listCodexModelNames(live.length > 0 ? live : CODEX_CURRENT_MODELS, [...CODEX_HIDDEN_MODELS, ...installedCodexHiddenModels]), FORMAL_AI_MODEL_ALIAS];
  }
  if (tool === 'antigravity') {
    const live = normalizeRuntimeModelIds(availableModels);
    if (live.length) return [...new Set([...live, ...Object.keys(deriveFamilyAliasesForTool(tool, live)), 'auto', FORMAL_AI_MODEL_ALIAS])];
  }
  const modelMap = getValidationModelMapForTool(tool);
  // Get unique short names (aliases) - exclude full model IDs that contain '/' or long claude- prefixed IDs
  const aliases = Object.keys(modelMap).filter(key => {
    // Keep short aliases only - exclude:
    // - Full model IDs with slashes (e.g., 'openai/gpt-4')
    // - Long claude-prefixed model IDs (e.g., 'claude-sonnet-4-5-20250929')
    // - Full gpt- prefixed IDs that are ONLY version numbers (e.g., 'gpt-4', 'gpt-4o', 'gpt-5')
    // But keep descriptive aliases like 'gpt-5-nano', 'gpt-5.3-codex', 'o3-mini', 'gpt5', etc.
    // Issue #1185: Updated regex to not filter out gpt-5-nano (a valid short alias)
    if (key.includes('/')) return false;
    if (key.match(/^claude-.*-\d{8}$/)) return false; // Full claude model IDs with date
    if (key.match(/^gpt-\d+[a-z]?$/)) return false; // Full gpt-N or gpt-No model IDs only (e.g., gpt-4, gpt-4o, gpt-5)
    // Issue #2591: one spelling per Claude model — the short alias. Full IDs,
    // dotted spellings (opus-5.5) and the retired Claude 3.x Haiku stay accepted.
    if (tool === 'claude' && (key.startsWith('claude-') || /\d\.\d/.test(key) || /^haiku-3(?:-5)?$/.test(key))) return false;
    // Gemini and Qwen: hide models their CLI no longer offers, and Gemini's
    // `3.8-flash` shorthands that duplicate the listed full IDs.
    if (tool === 'gemini' && (GEMINI_LEGACY_MODELS.includes(key) || /^\d/.test(key))) return false;
    if (tool === 'qwen' && QWEN_LEGACY_MODELS.includes(key)) return false;
    if (tool === 'agent' && AGENT_LEGACY_MODELS.includes(key)) return false;
    if (tool === 'opencode' && OPENCODE_LEGACY_MODELS.includes(key)) return false;
    return true;
  });
  return [...new Set(aliases)];
};

/**
 * Calculate Levenshtein distance between two strings (case-insensitive)
 * @param {string} a - First string
 * @param {string} b - Second string
 * @returns {number} The edit distance between the strings
 */
export const levenshteinDistance = (a, b) => {
  const aLower = a.toLowerCase();
  const bLower = b.toLowerCase();

  if (aLower === bLower) return 0;
  if (aLower.length === 0) return bLower.length;
  if (bLower.length === 0) return aLower.length;

  const matrix = [];

  for (let i = 0; i <= bLower.length; i++) {
    matrix[i] = [i];
  }

  for (let j = 0; j <= aLower.length; j++) {
    matrix[0][j] = j;
  }

  for (let i = 1; i <= bLower.length; i++) {
    for (let j = 1; j <= aLower.length; j++) {
      if (bLower.charAt(i - 1) === aLower.charAt(j - 1)) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(
          matrix[i - 1][j - 1] + 1, // substitution
          matrix[i][j - 1] + 1, // insertion
          matrix[i - 1][j] + 1 // deletion
        );
      }
    }
  }

  return matrix[bLower.length][aLower.length];
};

/**
 * Find the closest matching model names using fuzzy matching
 * @param {string} input - The user-provided model name
 * @param {string[]} validModels - Array of valid model names
 * @param {number} maxSuggestions - Maximum number of suggestions to return
 * @param {number} maxDistance - Maximum Levenshtein distance to consider
 * @returns {string[]} Array of suggested model names
 */
export const findSimilarModels = (input, validModels, maxSuggestions = 3, maxDistance = 3) => {
  const suggestions = validModels
    .map(model => ({
      model,
      distance: levenshteinDistance(input, model),
    }))
    .filter(({ distance }) => distance <= maxDistance)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, maxSuggestions)
    .map(({ model }) => model);
  return suggestions;
};

/**
 * Parse model name to extract base model and optional [1m] suffix
 * @param {string} model - The model name (e.g., "opus[1m]", "claude-opus-4-6[1m]")
 * @returns {{ baseModel: string, has1mSuffix: boolean }}
 */
export const parseModelWith1mSuffix = model => {
  if (!model || typeof model !== 'string') {
    return { baseModel: model, has1mSuffix: false };
  }

  const match = model.match(/^(.+?)\[1m\]$/i);
  if (match) {
    return { baseModel: match[1], has1mSuffix: true };
  }

  return { baseModel: model, has1mSuffix: false };
};

/**
 * Check if a model supports the [1m] context window
 * @param {string} model - The base model name (without [1m] suffix)
 * @param {string} tool - The tool name
 * @returns {boolean} True if the model supports 1M context
 */
export const supports1mContext = (model, tool = 'claude') => {
  if (tool !== 'claude') {
    return false;
  }

  const normalizedModel = model.toLowerCase();

  for (const supportedModel of MODELS_SUPPORTING_1M_CONTEXT) {
    if (supportedModel.toLowerCase() === normalizedModel) {
      return true;
    }
  }

  const modelMap = getValidationModelMapForTool(tool);
  const matchedKey = Object.keys(modelMap).find(key => key.toLowerCase() === normalizedModel);
  if (matchedKey) {
    const mappedModel = modelMap[matchedKey];
    for (const supportedModel of MODELS_SUPPORTING_1M_CONTEXT) {
      if (supportedModel.toLowerCase() === mappedModel.toLowerCase()) {
        return true;
      }
    }
  }

  return false;
};
/**
 * Validate a model name against the available models for a tool
 * Supports [1m] suffix for 1 million token context (Issue #1221)
 * @param {string} model - The model name to validate (e.g., "opus", "opus[1m]", "claude-opus-4-6[1m]")
 * @param {string} tool - The tool name ('claude', 'opencode', 'codex', 'agent', 'qwen', 'gemini')
 * @returns {{ valid: boolean, message?: string, suggestions?: string[], mappedModel?: string, has1mSuffix?: boolean }}
 */
export const validateModelName = (model, tool = 'claude') => {
  if (!model || typeof model !== 'string') {
    return {
      valid: false,
      message: 'Model name is required',
      suggestions: [],
    };
  }

  const { baseModel, has1mSuffix } = parseModelWith1mSuffix(model);

  const modelMap = getValidationModelMapForTool(tool);
  const availableNames = Object.keys(modelMap);

  const normalizedModel = baseModel.toLowerCase();
  const matchedKey = tool === 'codex' ? findCodexModelId(baseModel, availableNames) : availableNames.find(key => key.toLowerCase() === normalizedModel);

  if (matchedKey) {
    const mappedModel = modelMap[matchedKey];

    if (has1mSuffix) {
      if (!supports1mContext(baseModel, tool)) {
        const supportedModels = MODELS_SUPPORTING_1M_CONTEXT.filter(m => !m.includes('-')).join(', ');
        return {
          valid: false,
          message: `Model "${baseModel}" does not support [1m] context window.\n   Models supporting 1M context: ${supportedModels}`,
          suggestions: [],
        };
      }
      return {
        valid: true,
        mappedModel: `${mappedModel}[1m]`,
        has1mSuffix: true,
      };
    }

    return {
      valid: true,
      mappedModel,
      has1mSuffix: false,
    };
  }

  return buildUnrecognizedModelResult(model, tool);
};

// Model not found - provide helpful error with suggestions. `availableModels`
// is the live catalogue when one was discovered (issue #2591).
const buildUnrecognizedModelResult = (model, tool, availableModels = null) => {
  const { baseModel } = parseModelWith1mSuffix(model);
  const shortNames = getAvailableModelNames(tool, { availableModels });
  const suggestions = findSimilarModels(baseModel, shortNames);

  let message = `Unrecognized model: "${model}"`;

  if (suggestions.length > 0) {
    message += `\n   Did you mean ${suggestions.map(s => `"${s}"`).join(', ')}?`;
  }
  message += `\n   Available models for ${tool}: ${shortNames.join(', ')}`;

  if (tool === 'claude') {
    message += `\n   Tip: Use [1m] suffix for 1M context (e.g., opus[1m], sonnet[1m])`;
  }

  return {
    valid: false,
    message,
    suggestions,
  };
};

const normalizeRuntimeModelIds = models => {
  if (!Array.isArray(models)) return [];
  return [...new Set(models.map(model => (typeof model === 'string' ? model : model?.id)).filter(model => typeof model === 'string' && model.length > 0))];
};

const listMergedLiveModelIds = merged => normalizeRuntimeModelIds([...(merged?.bundledAndLive ?? []), ...(merged?.liveOnly ?? [])]);
const directLiveSources = { qwen: ['qwen-cli'], gemini: ['gemini-cli'], antigravity: ['antigravity-cli'], opencode: ['opencode-zen'], agent: ['opencode-zen', 'kilo-gateway'] };

const looksLikeDirectProviderModelId = (model, tool) => {
  if (typeof model !== 'string' || model.length > 200 || !/^[a-z0-9][a-z0-9._:/-]*$/i.test(model)) return false;
  const normalized = model.toLowerCase();
  switch (tool) {
    // Claude Code explicitly passes `claude-*` names through to Anthropic (and
    // arbitrary gateway names through a custom base URL). Restricting this
    // fallback to provider-shaped IDs preserves useful typo checks for aliases.
    case 'claude':
      return normalized.startsWith('claude-') || normalized.startsWith('anthropic/') || normalized.startsWith('anthropic.');
    case 'agent':
    case 'opencode':
      return /^[a-z0-9._-]+\/[a-z0-9][a-z0-9._:-]*$/i.test(model);
    case 'gemini':
      return normalized.startsWith('gemini-');
    case 'antigravity':
      return normalized.startsWith('gemini-') || /^[a-z0-9._-]+\/[a-z0-9][a-z0-9._:/-]*$/i.test(model);
    case 'qwen':
      return normalized.startsWith('qwen');
    default:
      // Codex has a local, authoritative catalogue. Do not turn every `gpt-*`
      // typo into a late provider failure when `codex debug models` can decide.
      return false;
  }
};

/**
 * Resolve a family alias against a live catalogue: `nova` once the installed
 * Codex CLI offers gpt-7-nova, `sol` → gpt-6.2-sol before this build knows it.
 * The installed Codex CLI is authoritative for Codex; Claude's live sources may
 * be partial, so they are merged with the bundled IDs (issue #2591).
 */
const resolveLiveFamilyAlias = (baseModel, toolName, liveModelIds, options) => {
  if (liveModelIds.length === 0 || !['codex', 'claude', 'antigravity'].includes(toolName)) return null;
  const prefix = toolName === 'codex' ? (baseModel.match(/^openai[/.]/i)?.[0] ?? '') : '';
  const alias = baseModel.slice(prefix.length).toLowerCase();
  const models = toolName === 'claude' ? [...Object.values(CLAUDE_MODELS), ...liveModelIds] : liveModelIds;
  const aliases = deriveFamilyAliasesForTool(toolName, toolName === 'codex' ? models.map(codexVersionSpelling) : models, options);
  const modelId = Object.hasOwn(aliases, alias) ? aliases[alias] : null;
  return modelId ? { alias, modelId, mappedModel: `${prefix.toLowerCase()}${modelId}` } : null;
};

const resolveAntigravitySelector = (model, modelIds, options) => {
  const normalized = model.toLowerCase();
  const exact = modelIds.find(id => id.toLowerCase() === normalized);
  if (exact) {
    const parsed = parseAntigravityModelId(exact);
    if (!parsed || parsed.tier) return { mappedModel: exact, exact: true };
  }
  const parsed = parseAntigravityModelId(model);
  if (options.useRouter && parsed?.tier) {
    // agy sends the base ID to the router and applies the tier in its request.
    const routedBase = modelIds.find(id => id.toLowerCase() === parsed.base.toLowerCase());
    if (routedBase) return { mappedModel: `${routedBase}-${parsed.tier}`, exact: false };
  }
  const effort = resolveAntigravityEffort(options);
  const alias = resolveLiveFamilyAlias(model, 'antigravity', modelIds, { preferredTier: effort === 'max' ? 'xhigh' : effort });
  if (alias) return { mappedModel: alias.mappedModel, exact: exact === alias.mappedModel };
  return exact ? { mappedModel: exact, exact: true } : null;
};

const validateAntigravityRuntimeModel = (model, staticValidation, liveModelIds, options) => {
  const { baseModel, has1mSuffix } = parseModelWith1mSuffix(model);
  if (typeof baseModel !== 'string' || !baseModel || has1mSuffix) return staticValidation;
  const live = liveModelIds.length > 0;
  const modelIds = live ? liveModelIds : Object.values(antigravityModels);
  const selection = resolveAntigravitySelector(baseModel, modelIds, options);
  if (!selection) {
    if (live) return buildUnrecognizedModelResult(model, 'antigravity', liveModelIds);
    if (looksLikeDirectProviderModelId(baseModel, 'antigravity')) return { valid: true, mappedModel: baseModel, has1mSuffix: false, source: 'provider' };
    return staticValidation;
  }

  const { mappedModel, exact } = selection;
  const effort = resolveAntigravityEffort({ ...options, model: mappedModel });
  const effortError = validateAntigravityEffort({ model, mappedModel, effort, liveModelIds, useRouter: options.useRouter });
  if (effortError) return effortError;
  traceModelResolution(live ? 'antigravity live' : 'antigravity bundled', { model, mappedModel, effort });
  return { valid: true, mappedModel, has1mSuffix: false, source: live ? (exact ? 'live' : 'live-alias') : 'bundled' };
};

const configuredCodexProviderFor = options => {
  if (options.useRouter) return null;
  if (options.codexProvider !== undefined) return options.codexProvider;
  if (options.availableModels !== undefined || options.availableCodexModels !== undefined) return null;
  return getConfiguredCodexProvider(options);
};

const discoverRuntimeModels = async (toolName, options) => {
  const installed = toolName === 'codex' && !options.useRouter ? await getInstalledCodexModels() : null;
  const discovered = normalizeRuntimeModelIds(installed);

  if (options.useRouter || options.loadCatalogue) {
    try {
      const getCatalogue = options.getCatalogue ?? (await import('../model-catalogue.lib.mjs')).getMergedModelCatalogue;
      const sourceIds = options.useRouter ? ['router'] : directLiveSources[toolName];
      const merged = await getCatalogue({ tool: toolName, ...(sourceIds && { sourceIds }), ...(options.catalogueOptions ?? {}), ...(options.useRouter && { sourceIds }) });
      if (options.useRouter && merged?.catalogue) {
        const router = merged.catalogue.sources?.find(source => source.id === 'router');
        if (router?.stale) await (options.log ?? log)('Using a cached router model catalogue because live discovery is unavailable.', { level: 'warn' });
        return router?.status === 'ok' ? router.models : null;
      }
      if (toolName === 'antigravity' && merged?.catalogue) {
        const source = merged.catalogue.sources?.find(entry => entry.id === 'antigravity-cli');
        return source?.status === 'ok' && !source.stale ? normalizeRuntimeModelIds(source.models) : null;
      }
      discovered.push(...listMergedLiveModelIds(merged));
    } catch (error) {
      // Discovery is best-effort. The original validation error remains more
      // useful than a Docker/network error from an optional catalogue source.
      traceModelResolution('live catalogue unavailable', { tool: toolName, error: error?.message });
    }
  }
  return installed === null && discovered.length === 0 ? null : discovered;
};

/**
 * Validate a model name against the bundled and the authoritative runtime catalogue.
 *
 * Codex aliases use the newest member of their family in the installed catalogue.
 * A new exact ID is accepted when the
 * installed CLI/router reports it, even when Hive Mind was released before that
 * model existed, and the alias for a new family is derived from it.
 */
export const validateRuntimeModelName = async (model, tool = 'claude', options = {}) => {
  const toolName = String(tool || 'claude').toLowerCase();
  if (toolName === 'codex') options = { ...options, useRouter: isRouterEnabled(options) };
  const directCodex = toolName === 'codex' && !options.useRouter;
  const stockModelName = value => (directCodex && typeof value === 'string' ? value.replace(/^openai[/.](?=gpt-)/iu, '') : value);
  let staticValidation = validateModelName(stockModelName(model), toolName);
  if (staticValidation.valid && isFormalAiModel(staticValidation.mappedModel)) {
    if (options.providerOnly) return { valid: false, message: 'Choose a fallback model from the configured Codex provider. Formal AI uses its own provider.' };
    return { ...staticValidation, source: 'bundled' };
  }

  if (toolName === 'antigravity' && staticValidation.mappedModel === 'auto') return { ...staticValidation, source: 'bundled' };
  if (toolName === 'codex') {
    const provider = await configuredCodexProviderFor(options);
    if (provider) return validateConfiguredCodexModel(model, provider, staticValidation.mappedModel);
  }

  let configuredModel = options.configuredModel;
  if (!options.useRouter && configuredModel === undefined && options.deferCodexAvailability) {
    const { readConfiguredProviderModel } = await import('../tool-provider-projection.lib.mjs');
    configuredModel = await readConfiguredProviderModel(toolName, options);
  }
  if (toolName === 'codex' && typeof model === 'string' && model.toLowerCase() === 'default') {
    model = await resolveRuntimeDefaultModel(toolName, { ...options, configuredModel, codexProvider: null, availableCodexModels: options.availableModels });
    if (!model) return { valid: false, message: 'No eligible default model in the Codex catalogue. Choose an available model with --model.' };
    staticValidation = validateModelName(stockModelName(model), toolName);
  }
  if (typeof model === 'string' && toolName !== 'antigravity' && model === configuredModel && !options.useRouter) {
    return { valid: true, mappedModel: model, has1mSuffix: /\[1m\]$/iu.test(model), source: 'operator-config' };
  }

  const { baseModel, has1mSuffix } = parseModelWith1mSuffix(model);
  // Queues and orchestrators can run with an older CLI than the eventual task.
  // The actual launch checks its catalogue after CLI refresh.
  if (options.deferCodexAvailability && !options.useRouter && options.availableModels === undefined && toolName === 'codex' && !has1mSuffix && isVersionedCodexModel(baseModel)) return { valid: true, mappedModel: baseModel, has1mSuffix: false, source: 'deferred' };
  const loadCatalogue = options.loadCatalogue || toolName === 'antigravity' || (!staticValidation.valid && Boolean(directLiveSources[toolName]));
  const availableModels = options.availableModels === undefined ? await discoverRuntimeModels(toolName, { ...options, loadCatalogue }) : options.availableModels;
  const liveModelIds = normalizeRuntimeModelIds(availableModels);
  if (toolName === 'codex' && Array.isArray(availableModels)) options.onCodexModels?.(eligibleCodexIds(availableModels, options));
  if (toolName === 'antigravity') return validateAntigravityRuntimeModel(model, staticValidation, liveModelIds, options);
  const suffix = has1mSuffix ? '[1m]' : '';

  if (toolName === 'codex' && !has1mSuffix && typeof baseModel === 'string') {
    const lookupId = stockModelName(baseModel);
    const exact = findCodexModelId(lookupId, liveModelIds);
    if (exact) {
      if (exact.toLowerCase() !== lookupId.toLowerCase()) registerRuntimeModelAlias('codex', lookupId, exact);
      return { valid: true, mappedModel: exact, has1mSuffix: false, source: 'live' };
    }
    if (options.useRouter) {
      const routedAlias = resolveProviderAlias(baseModel, liveModelIds);
      if (routedAlias) return { valid: true, mappedModel: routedAlias, has1mSuffix: false, source: 'live-alias' };
    }
    const equivalent = codexVersionMatches(lookupId, liveModelIds);
    if (equivalent.length > 1) return { valid: false, message: `Ambiguous Codex model "${model}". Use an exact model ID: ${equivalent.join(', ')}.` };
    if (options.useRouter && /^gpt-/i.test(baseModel)) {
      const qualified = liveModelIds.filter(id => /^openai[/.]/i.test(id) && codexVersionSpelling(id.replace(/^openai[/.]/i, '')) === codexVersionSpelling(baseModel));
      if (qualified.length === 1) return { valid: true, mappedModel: qualified[0], has1mSuffix: false, source: 'live' };
      if (qualified.length > 1) return { valid: false, message: `Ambiguous routed Codex model "${model}". Use an exact model ID: ${qualified.join(', ')}.` };
    }
  }

  const liveAlias = typeof baseModel === 'string' ? resolveLiveFamilyAlias(baseModel, toolName, liveModelIds) : null;
  if (liveAlias) {
    const mappedModel = `${liveAlias.mappedModel}${suffix}`;
    const bundledCodexAlias = toolName === 'codex' && Object.hasOwn(CODEX_MODEL_VARIANTS, baseModel.toLowerCase()) ? CODEX_MODEL_VARIANTS[baseModel.toLowerCase()] : null;
    const bundledId = bundledCodexAlias ? bundledCodexAlias.replace(/^openai[/.]/i, '') : null;
    const fallback = bundledId && bundledId !== liveAlias.modelId && !liveModelIds.includes(bundledId) && deriveFamilyAliasesForTool('codex', [bundledId, liveAlias.modelId])[liveAlias.alias] === bundledId;
    if (fallback || !staticValidation.valid || staticValidation.mappedModel !== mappedModel) {
      registerRuntimeModelAlias(toolName, liveAlias.alias, liveAlias.modelId);
      traceModelResolution('live alias', { tool: toolName, model, mappedModel: liveAlias.mappedModel, bundled: staticValidation.mappedModel ?? null });
      const warning = fallback ? `Codex model "${bundledId}" for alias "${model}" is missing from the installed CLI catalogue (codex debug models). Using "${liveAlias.mappedModel}".` : undefined;
      return { valid: true, mappedModel, has1mSuffix, source: 'live-alias', ...(warning && { warning }) };
    }
  }

  if (staticValidation.valid) {
    traceModelResolution('bundled', { tool: toolName, model, mappedModel: staticValidation.mappedModel });
    const bareModelId = String(staticValidation.mappedModel).replace(/\[1m\]$/i, '');
    // The installed Codex CLI is authoritative: a pinned model it no longer offers
    // fails only after the run starts, so say so while the user can still react.
    if (toolName === 'codex' && Array.isArray(availableModels) && !findCodexModelId(bareModelId, liveModelIds)) {
      const visibleModels = listCodexModelNames(liveModelIds, [...installedCodexHiddenModels]);
      const choices = visibleModels.length ? ` Available models include ${visibleModels.join(', ')}.` : '';
      const source = options.useRouter ? 'selected router' : "installed Codex CLI's catalogue (codex debug models)";
      return { valid: false, message: `Model "${model}" (${bareModelId}) is not in the ${source}.${choices} Upgrade Codex or choose an available model.` };
    }
    return { ...staticValidation, source: 'bundled' };
  }

  const exact = liveModelIds.find(candidate => candidate.toLowerCase() === String(baseModel).toLowerCase());
  if (exact && !has1mSuffix) {
    traceModelResolution('live', { tool: toolName, model, mappedModel: exact });
    return { valid: true, mappedModel: exact, has1mSuffix: false, source: 'live' };
  }

  // `opus-6` names a Claude version released after this build (issue #2591).
  const claudeShorthand = toolName === 'claude' ? expandClaudeVersionShorthand(baseModel, CLAUDE_FAMILIES) : null;
  if (claudeShorthand) {
    traceModelResolution('claude version shorthand', { model, mappedModel: claudeShorthand });
    return { valid: true, mappedModel: `${claudeShorthand}${suffix}`, has1mSuffix, source: 'provider' };
  }

  if (!has1mSuffix && looksLikeDirectProviderModelId(baseModel, toolName)) {
    return { valid: true, mappedModel: baseModel, has1mSuffix: false, source: 'provider' };
  }

  traceModelResolution('unrecognized', { tool: toolName, model, liveModels: liveModelIds });
  return toolName === 'codex' && liveModelIds.length > 0 ? buildUnrecognizedModelResult(model, toolName, liveModelIds) : staticValidation;
};

export const CLAUDE_SUB_AGENT_MODEL_INHERIT = 'inherit';

export const normalizeClaudeSubAgentModelName = model => {
  if (model === undefined || model === null) return model;
  if (typeof model !== 'string') return model;

  const trimmed = model.trim();
  return trimmed.toLowerCase() === CLAUDE_SUB_AGENT_MODEL_INHERIT ? CLAUDE_SUB_AGENT_MODEL_INHERIT : trimmed;
};

const looksLikeClaudeProviderModelId = model => {
  if (typeof model !== 'string') return false;
  const normalized = model.toLowerCase();
  return normalized.startsWith('claude-') || normalized.startsWith('anthropic/') || normalized.startsWith('anthropic.') || normalized.includes('.anthropic.');
};

/**
 * Validate the Claude Code subagent/agent-team model override.
 *
 * Claude Code documents CLAUDE_CODE_SUBAGENT_MODEL as accepting full provider
 * model IDs, normal Claude model aliases, and the special value "inherit".
 * Keep "inherit" scoped to this option so it does not become a valid main
 * session model.
 *
 * @param {string} model - The subagent model override value
 * @returns {{ valid: boolean, message?: string, suggestions?: string[], mappedModel?: string }}
 */
export const validateClaudeSubAgentModelName = model => {
  const normalized = normalizeClaudeSubAgentModelName(model);

  if (normalized === CLAUDE_SUB_AGENT_MODEL_INHERIT) {
    return {
      valid: true,
      mappedModel: CLAUDE_SUB_AGENT_MODEL_INHERIT,
    };
  }

  const validation = validateModelName(normalized, 'claude');
  if (validation.valid) return validation;
  if (looksLikeClaudeProviderModelId(normalized)) {
    return {
      valid: true,
      mappedModel: normalized,
    };
  }
  return validation;
};

export const mapClaudeSubAgentModelToEnvValue = model => {
  const result = validateClaudeSubAgentModelName(model);
  if (result.valid && result.mappedModel) return result.mappedModel;
  const normalized = normalizeClaudeSubAgentModelName(model);
  return mapModelForTool('claude', normalized);
};

/**
 * Validate model name and exit with error if invalid
 * This is the main entry point for model validation in solve.mjs, hive.mjs, etc.
 * @param {string} model - The model name to validate
 * @param {string} tool - The tool name ('claude', 'opencode', 'codex', 'agent', 'qwen', 'gemini')
 * @param {Function} exitFn - Function to call for exiting (default: process.exit)
 * @returns {Promise<boolean>} True if valid, exits process if invalid
 */
export const validateAndExitOnInvalidModel = async (model, tool = 'claude', exitFn = null, options = {}) => {
  const result = await validateRuntimeModelName(model, tool, options);
  if (result.valid && result.warning) await log(`\u26A0\uFE0F ${result.warning}`, { level: 'warn' });

  if (!result.valid) {
    await log(`\u274C ${result.message}`, { level: 'error' });

    if (exitFn) {
      await exitFn(1, 'Invalid model name');
    } else {
      process.exit(1);
    }
    return false;
  }

  options.onResolved?.(result.mappedModel);
  return true;
};

/**
 * Validate --sub-agent-model and exit with error if invalid.
 *
 * This option maps to Claude Code's CLAUDE_CODE_SUBAGENT_MODEL, so it is only
 * meaningful for the Claude tool even when solve/hive supports multiple tools.
 *
 * @param {string} model - The subagent model override value
 * @param {string} tool - The selected tool
 * @param {Function} exitFn - Function to call for exiting (default: process.exit)
 * @returns {Promise<boolean>} True if valid, exits process if invalid
 */
export const validateAndExitOnInvalidClaudeSubAgentModel = async (model, tool = 'claude', exitFn = null) => {
  if (model === undefined || model === null || model === '') return true;

  if (tool !== 'claude') {
    await log(`❌ --sub-agent-model is only supported with --tool claude (current tool: ${tool})`, { level: 'error' });
    if (exitFn) {
      await exitFn(1, '--sub-agent-model requires --tool claude');
    } else {
      process.exit(1);
    }
    return false;
  }

  const result = validateClaudeSubAgentModelName(model);

  if (!result.valid) {
    await log(`❌ Invalid --sub-agent-model: ${result.message}`, { level: 'error' });
    if (exitFn) {
      await exitFn(1, 'Invalid sub-agent model name');
    } else {
      process.exit(1);
    }
    return false;
  }

  return true;
};

/**
 * Format the list of available models for help text
 * @param {string} tool - The tool name
 * @returns {string} Formatted list of available models
 */
export const formatAvailableModelsForHelp = (tool = 'claude') => {
  const names = getAvailableModelNames(tool);
  return names.join(', ');
};

// ─── MODEL INFO FUNCTIONS ────────────────────────────────────────────────────

/**
 * Map tool identifier to user-friendly display name.
 * @param {string|null} tool - The tool identifier (claude, codex, opencode, agent, qwen, gemini)
 * @returns {string} User-friendly display name
 */
export const getToolDisplayName = tool => {
  const name = (tool || '').toString().toLowerCase();
  switch (name) {
    case 'claude':
      return 'Anthropic Claude Code';
    case 'codex':
      return 'OpenAI Codex';
    case 'opencode':
      return 'OpenCode';
    case 'agent':
      return 'Agent CLI';
    case 'antigravity':
      return 'Google Antigravity CLI';
    case 'gemini':
      return 'Google Gemini CLI';
    case 'qwen':
      return 'Qwen Code';
    default:
      return 'AI tool';
  }
};

/**
 * Cached models.dev API response to avoid repeated network requests.
 */
let modelsDevCache = null;

/**
 * Fetch the full models.dev API data with caching.
 * @returns {Promise<Object|null>} The full API response or null on failure
 */
const fetchModelsDevApi = async () => {
  if (modelsDevCache) return modelsDevCache;
  // Shares the bounded fetcher, so a stalled models.dev cannot hold a comment or a run open.
  modelsDevCache = await fetchSharedModelsDevApi();
  return modelsDevCache;
};

/**
 * Fetch model metadata from models.dev API.
 * @param {string} modelId - The model ID (e.g., "claude-opus-4-6", "opencode/grok-code")
 * @returns {Promise<Object|null>} Model metadata or null if not found
 */
export const fetchModelInfoForComment = async modelId => {
  if (!modelId) return null;
  try {
    const apiData = await fetchModelsDevApi();
    if (!apiData) return null;

    const lookupId = modelId.includes('/') ? modelId.split('/').pop() : modelId;
    if (apiData.anthropic?.models?.[lookupId]) {
      const modelInfo = { ...apiData.anthropic.models[lookupId] };
      modelInfo.provider = apiData.anthropic.name || 'Anthropic';
      return modelInfo;
    }

    for (const provider of Object.values(apiData)) {
      if (provider.models && provider.models[lookupId]) {
        const modelInfo = { ...provider.models[lookupId] };
        modelInfo.provider = provider.name || provider.id;
        return modelInfo;
      }
    }

    if (lookupId !== modelId) {
      for (const provider of Object.values(apiData)) {
        if (provider.models && provider.models[modelId]) {
          const modelInfo = { ...provider.models[modelId] };
          modelInfo.provider = provider.name || provider.id;
          return modelInfo;
        }
      }
    }

    return null;
  } catch {
    return null;
  }
};

/**
 * Normalize model ID for comparison purposes (strip suffixes, lowercase).
 * @param {string} modelId - A model ID or alias
 * @returns {string} Normalized ID
 */
const normalizeForComparison = modelId => {
  if (!modelId) return '';
  return modelId
    .toLowerCase()
    .replace(/\[1m\]$/i, '')
    .trim();
};

/**
 * Check if a requested model alias matches an actual model ID.
 * @param {string} requestedModel - The --model flag value (alias or full ID)
 * @param {string} actualModelId - The actual model ID from CLI output
 * @param {string|null} tool - The tool being used
 * @returns {boolean}
 */
const doesRequestedMatchActual = (requestedModel, actualModelId, tool) => {
  if (!requestedModel || !actualModelId) return false;
  const resolvedRequested = resolveModelId(requestedModel, tool);
  const normResolved = normalizeForComparison(resolvedRequested);
  const normActual = normalizeForComparison(actualModelId);
  if (normResolved === normActual) return true;
  if (normActual.startsWith(normResolved) || normResolved.startsWith(normActual)) return true;
  return false;
};

/**
 * Build model information string for PR/issue comments.
 *
 * @param {Object} options - Model info options
 * @param {string|null} options.requestedModel - The model requested via --model flag
 * @param {string|null} options.tool - The tool used (claude, agent, opencode, codex, qwen, gemini)
 * @param {Object|null} options.pricingInfo - Pricing info from tool result
 * @param {Object|null} options.modelInfo - Pre-fetched model metadata from models.dev
 * @param {Array<{modelId: string, modelInfo: Object|null}>|null} options.modelsUsed - Actual models used from CLI JSON output
 * @returns {string} Formatted markdown string for model info section
 */
/**
 * Compute the share (0-100) of total output tokens that a given model produced.
 * Used to report how much of the run actually ran on the fallback model, so the
 * PR/issue comment can manage expectations precisely (Issue #2037 review).
 * @param {Object|null} modelUsage - map of modelId -> { outputTokens } (or output_tokens)
 * @param {string} modelId - the model whose share to compute
 * @returns {number|null} integer percentage, or null when no output-token data
 */
const computeOutputTokenSharePercent = (modelUsage, modelId) => {
  if (!modelUsage || typeof modelUsage !== 'object' || !modelId) return null;
  const target = normalizeForComparison(modelId);
  let total = 0;
  let matched = 0;
  for (const [id, usage] of Object.entries(modelUsage)) {
    const out = Number(usage?.outputTokens ?? usage?.output_tokens ?? 0) || 0;
    if (out <= 0) continue;
    total += out;
    if (normalizeForComparison(id) === target) matched += out;
  }
  if (total <= 0) return null;
  return Math.round((matched / total) * 100);
};

export const buildModelInfoString = ({ requestedModel = null, tool = null, pricingInfo = null, modelInfo = null, modelsUsed = null, thinkingInfo = null, fallbackModel = null, modelUsage = null, actualModelUnknownReason = null } = {}) => {
  const hasRequested = requestedModel !== null && requestedModel !== undefined;
  const hasModelsUsed = Array.isArray(modelsUsed) && modelsUsed.length > 0;
  const hasModelInfo = modelInfo !== null;
  const hasPricingModel = pricingInfo?.modelId || pricingInfo?.modelName;

  if (!hasRequested && !hasModelsUsed && !hasModelInfo && !hasPricingModel) return '';

  let info = '\n\n### \uD83E\uDD16 **Models used:**';
  if (tool) {
    info += `\n- Tool: ${getToolDisplayName(tool)}`;
  }

  if (hasRequested) {
    // Issue #1949: the bare alias (e.g. "opus") is ambiguous \u2014 show the full model
    // ID it resolves to so reviewers know exactly which model ran, e.g.
    // "Requested: `opus` (`claude-opus-4-8`)". When the alias already equals its
    // resolved ID (or cannot be resolved) we just print the alias once.
    // Issue #2840: that resolution is the bundled catalogue's view of the alias, not
    // a report from the tool. When nothing reported the model that ran, say so on
    // this line instead of presenting the guess as the bold "Model:" below.
    const actualUnknown = !hasModelsUsed && !hasModelInfo && !hasPricingModel && actualModelUnknownReason;
    const requestedLabel = actualUnknown ? `Requested (actual model unknown \u2014 ${actualModelUnknownReason})` : 'Requested';
    const resolvedRequested = resolveModelId(requestedModel, tool);
    if (resolvedRequested && String(resolvedRequested).toLowerCase() !== String(requestedModel).toLowerCase()) {
      info += `\n- ${requestedLabel}: \`${requestedModel}\` (\`${resolvedRequested}\`)`;
    } else {
      info += `\n- ${requestedLabel}: \`${requestedModel}\``;
    }
  }

  // Issue #1949: surface the requested thinking level alongside the model so the
  // comment records how deeply the model was asked to think (null = tool default).
  if (thinkingInfo) {
    info += `\n- Thinking level: ${thinkingInfo}`;
  }

  if (hasModelsUsed) {
    const [mainEntry, ...supportingEntries] = modelsUsed;
    const mainModelId = mainEntry.modelId;
    const mainModelMeta = mainEntry.modelInfo;

    const mainMatches = hasRequested ? doesRequestedMatchActual(requestedModel, mainModelId, tool) : true;

    const mainModelName = mainModelMeta?.name || mainModelId;
    const modelLabel = supportingEntries.length > 0 ? 'Main model' : 'Model';

    // Issue #2037: A mismatch between the requested model and the model that
    // actually ran happens when the run was downgraded to the configured fallback
    // model (e.g. Codex reported the requested `gpt-5.6-sol` was "at capacity", so
    // the retry loop switched to `gpt-5.6-terra`). Even though the fallback did its
    // job, the user did *not* get the model they asked for in full detail, so this
    // is still surfaced as a \u26A0\uFE0F warning (Issue #2037 review) \u2014 but a
    // clearer one that explains it was an automatic capacity fallback rather than an
    // unexplained mismatch. When output-token data is available we also report the
    // share of output tokens produced by the fallback model, so expectations are set
    // precisely.
    const matchesFallback = hasRequested && !mainMatches && fallbackModel ? doesRequestedMatchActual(fallbackModel, mainModelId, tool) : false;

    if (mainMatches) {
      info += `\n- **${modelLabel}: ${mainModelName}** (\`${mainModelId}\`)`;
    } else {
      info += `\n- **${modelLabel}: ${mainModelName}** (\`${mainModelId}\`)`;
      if (hasRequested) {
        const sharePercent = computeOutputTokenSharePercent(modelUsage, mainModelId);
        const shareSuffix = sharePercent !== null ? ` (fallback model produced ${sharePercent}% of output tokens)` : '';
        if (matchesFallback) {
          info += `\n- \u26A0\uFE0F **Warning**: Requested model \`${requestedModel}\` was unavailable (at capacity); automatically fell back to \`${mainModelId}\`${shareSuffix}`;
        } else {
          info += `\n- \u26A0\uFE0F **Warning**: Main model \`${mainModelId}\` does not match requested model \`${requestedModel}\`${shareSuffix}`;
        }
      }
    }

    if (supportingEntries.length > 0) {
      info += '\n- **Additional models:**';
      for (const entry of supportingEntries) {
        const name = entry.modelInfo?.name || entry.modelId;
        info += `\n  *  **${name}** (\`${entry.modelId}\`)`;
      }
    }
  } else if (hasModelInfo) {
    const mainModelName = modelInfo.name || (pricingInfo?.modelId ? pricingInfo.modelId : null) || 'Unknown';
    info += `\n- Model: ${mainModelName}`;
    if (modelInfo.id) info += ` (ID: \`${modelInfo.id}\`)`;
    if (modelInfo.provider) info += `\n- Provider: ${modelInfo.provider}`;
    if (modelInfo.knowledge) info += `\n- Knowledge cutoff: ${modelInfo.knowledge}`;
  } else if (hasPricingModel) {
    const modelId = pricingInfo.modelId || null;
    const modelName = pricingInfo.modelName || modelId || 'Unknown';
    if (modelId && modelId !== modelName) {
      info += `\n- Model: ${modelName} (ID: \`${modelId}\`)`;
    } else {
      info += `\n- Model: ${modelName}`;
    }
    if (pricingInfo.provider) info += `\n- Provider: ${pricingInfo.provider}`;
  }

  return info;
};
/**
 * Resolve the full model ID from a user-provided alias using the model mapping.
 * @param {string|null} requestedModel - The model alias (e.g., "opus", "sonnet")
 * @param {string|null} tool - The tool being used
 * @returns {string|null} The full model ID or null
 */
export const resolveModelId = (requestedModel, tool) => {
  if (!requestedModel) return null;

  try {
    const toolName = (tool || 'claude').toString().toLowerCase();
    const cleanModel = requestedModel.replace(/\[1m\]$/i, '');
    return mapModelForTool(toolName, cleanModel);
  } catch {
    return requestedModel;
  }
};

export const defaultFallbackModels = {
  claude: {
    // Claude Fable 5's safety classifiers can refuse high-risk requests and hand them
    // off to Claude Opus; mirror that documented fallback here (Issue #1875).
    // See: https://platform.claude.com/docs/en/about-claude/models/introducing-claude-fable-5-and-claude-mythos-5
    'claude-fable-5': 'opus',
    // Claude Fable 5.1 steps down to the previous Fable generation before leaving
    // the Mythos class entirely, so a capacity failure keeps the same model family
    // (Issue #2202).
    'claude-fable-5-1': 'fable-5',
    'claude-fable-5-2': 'fable-5-1',
    // Claude Mythos 5 (limited availability) falls back to the generally available
    // Mythos-class model, Claude Fable 5 (Issue #1875).
    'claude-mythos-5': 'fable',
    // Claude Mythos 5.1 (invite only) falls back to the generally available
    // Mythos-class model, which the `fable` alias now resolves to (Issue #2202).
    'claude-mythos-5-1': 'fable',
    // Opus 5.5 is the current pinned Opus ID. The bare `opus` default is kept
    // rolling for direct Claude Code runs (Issue #2290).
    'claude-opus-5-5': 'opus-5',
    // Claude Opus 5 falls back to the prior Opus generation (Issue #2096).
    'claude-opus-5': 'opus-4-8',
    'claude-opus-4-8': 'opus-4-7',
    'claude-opus-4-7': 'opus-4-6',
    // Claude Sonnet 5 falls back to the prior Sonnet generation (Issue #2003).
    'claude-sonnet-5': 'sonnet-4-6',
    // Sonnet 5.5 and Haiku 5.5 step down one generation (Issue #2771).
    'claude-sonnet-5-5': 'sonnet-5',
    'claude-haiku-5-5': 'haiku-4-5',
  },
  codex: {
    'gpt-6-sol': 'gpt-5.6-sol',
    'openai.gpt-6-sol': 'openai.gpt-5.6-sol',
    'gpt-6-luna': 'gpt-5.6-sol',
    'openai.gpt-6-luna': 'openai.gpt-5.6-sol',
    'gpt-reserve': 'gpt-6-sol',
    // Issue #2037 (review): order fallbacks by *intelligence / size tier*, not by
    // generation. Within GPT-5.6, `sol` is the flagship and `terra` is the next tier
    // down; `luna` is a smaller/cheaper variant. When `gpt-5.6-sol` is at capacity the
    // closest replacement is `gpt-5.6-terra`, and the next-closest to `gpt-5.6-terra`
    // is the previous generation's flagship `gpt-5.5` (a larger, more capable model
    // than the smaller `gpt-5.6-luna`), then `gpt-5.5 -> gpt-5.4 -> gpt-5.2`, and so
    // on. So the flagship chain walks sol -> terra -> gpt-5.5 -> gpt-5.4 -> gpt-5.2
    // and never detours through the smaller `luna` tier. The smaller `luna` variant,
    // if requested directly, steps down to the previous full generation as well.
    // GPT-6 Astra is preview-gated, so a fallback is the difference between a
    // degraded run and a failed one; it steps down to the GPT-5.6 flagship
    // (Issue #2202).
    // Issue #2591: Astra now steps down to the newest generally available Sol.
    'gpt-6-astra': 'gpt-6.1-sol',
    'openai.gpt-6-astra': 'openai.gpt-6.1-sol',
    'gpt-6.1-sol': 'gpt-6-sol',
    'openai.gpt-6.1-sol': 'openai.gpt-6-sol',
    'gpt-6.2-sol': 'gpt-6.1-sol',
    'openai.gpt-6.2-sol': 'openai.gpt-6.1-sol',
    'gpt-6.2-astra': 'gpt-6.2-sol',
    'openai.gpt-6.2-astra': 'openai.gpt-6.2-sol',
    'gpt-6.3-astra': 'gpt-6.2-sol',
    'openai.gpt-6.3-astra': 'openai.gpt-6.2-sol',
    'gpt-5.6-sol': 'gpt-5.6-terra',
    'gpt-5.6-terra': 'gpt-5.5',
    'gpt-5.6-luna': 'gpt-5.5',
    // GPT-5.6 Cyber is gated on the Daybreak program (Issue #2202).
    'gpt-5.6-cyber': 'gpt-5.6-sol',
    'openai.gpt-5.6-cyber': 'openai.gpt-5.6-sol',
    'openai.gpt-5.6-sol': 'openai.gpt-5.6-terra',
    'openai.gpt-5.6-terra': 'openai.gpt-5.5',
    'openai.gpt-5.6-luna': 'openai.gpt-5.5',
    'openai.gpt-5.5': 'openai.gpt-5.4',
    'openai.gpt-5.4': 'openai.gpt-5.2',
    'gpt-5.5': 'gpt-5.4',
    'gpt-5.4': 'gpt-5.2',
  },
};

export const resolveDefaultFallbackModel = (tool, model) => {
  if (!model) return null;

  const toolName = (tool || 'claude').toString().toLowerCase();
  const resolvedModel = resolveModelId(model, toolName);
  if (toolName === 'codex' && typeof resolvedModel === 'string' && resolvedModel.startsWith('openai/')) {
    return defaultFallbackModels.codex[resolvedModel.replace(/^openai\//u, 'openai.')]?.replace(/^openai\./u, 'openai/') ?? null;
  }
  return defaultFallbackModels[toolName]?.[resolvedModel] || null;
};

// Skip missing hops on sparse installations without weakening explicit pins.
export function resolveAvailableCodexFallback(model, ids) {
  let candidate = resolveDefaultFallbackModel('codex', model);
  while (candidate && ids) {
    const advertised = findCodexModelId(candidate, ids) ?? findCodexModelId(candidate.replace(/^openai[/.]/, ''), ids);
    if (advertised) return advertised;
    candidate = resolveDefaultFallbackModel('codex', candidate);
  }
  return candidate;
}

export const resolveConfiguredCodexFallbackModel = (provider, model, previousModels = []) => selectConfiguredCodexFallback(provider, model, previousModels, defaultFallbackModels.codex);

/**
 * Fetch model info and build the complete model information string for PR comments.
 * Uses actual models from CLI JSON output when available.
 *
 * Issue #2840: only models the tool itself reported are rendered as the bold
 * "Model:". When there is none, the requested alias is shown with the reason the
 * actual model is unknown, never its bundled resolution dressed up as the model that ran.
 *
 * @param {Object} options
 * @param {string|null} options.requestedModel - The --model flag value
 * @param {string|null} options.tool - The tool used (claude, agent, opencode, codex, qwen, gemini)
 * @param {Object|null} options.pricingInfo - Pricing info from tool result
 * @param {Array<string>|null} options.actualModelIds - Actual model IDs from CLI JSON output
 * @param {string|null} options.actualModelUnknownReason - Why no actual model is known, shown next to the requested alias (Issue #2840)
 * @returns {Promise<string>} Formatted markdown model info section
 */
export const getModelInfoForComment = async ({ requestedModel = null, tool = null, pricingInfo = null, actualModelIds = null, thinkingInfo = null, fallbackModel = null, modelUsage = null, actualModelUnknownReason = 'not reported by the tool' } = {}) => {
  let modelIds = [];

  if (Array.isArray(actualModelIds) && actualModelIds.length > 0) {
    modelIds = actualModelIds;
  } else if (pricingInfo?.modelId) {
    modelIds = [pricingInfo.modelId];
  }

  const modelsUsed = [];
  for (const modelId of modelIds) {
    let meta = null;
    try {
      meta = await fetchModelInfoForComment(modelId);
    } catch {
      await log('  \u26A0\uFE0F  Could not fetch model info from models.dev', { verbose: true });
    }
    modelsUsed.push({ modelId, modelInfo: meta });
  }

  const firstModelInfo = modelsUsed.length > 0 ? modelsUsed[0].modelInfo : null;
  return buildModelInfoString({
    requestedModel,
    tool,
    pricingInfo,
    modelInfo: modelsUsed.length === 0 ? firstModelInfo : null,
    modelsUsed: modelsUsed.length > 0 ? modelsUsed : null,
    thinkingInfo,
    fallbackModel,
    modelUsage,
    actualModelUnknownReason,
  });
};
