import { FORMAL_AI_MODEL_ALIAS, isFormalAiModel } from '../../formal-ai/model.mjs';
import { normalizeThinkLevel } from '../think-level.mjs';

// Hive Mind refreshes the binary separately, before starting the task.
export const ANTIGRAVITY_HEADLESS_ENV = Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
export const ANTIGRAVITY_MODEL_TIERS = Object.freeze(['low', 'medium', 'high', 'xhigh']);

export const isAntigravityTool = tool => tool === 'antigravity' || tool === 'agy';
export const antigravitySelector = model => model?.replace(/^google\/(?=gemini-)/i, '');

export const parseAntigravityModelId = model => {
  const match = /^(gemini-(\d+(?:\.\d+)*)-([a-z][a-z0-9]*(?:-[a-z0-9]+)*?))(?:-(low|medium|high|xhigh))?$/i.exec(antigravitySelector(model));
  if (!match) return null;
  const [, base, version, family, tier] = match;
  return { base, version, family: family.toLowerCase(), tier: tier?.toLowerCase() };
};

export const antigravityModelId = model => parseAntigravityModelId(model)?.base ?? antigravitySelector(model);

export const buildAntigravityModelArgs = (model, effort, supportsEffort = true) => {
  const selector = isFormalAiModel(model) ? FORMAL_AI_MODEL_ALIAS : antigravitySelector(model);
  const parsed = parseAntigravityModelId(selector);
  const id = supportsEffort && parsed ? parsed.base : selector;
  const args = id && id.toLowerCase() !== 'auto' ? ['--model', id] : [];
  const level = supportsEffort ? (effort ?? parsed?.tier) : parsed?.tier;
  if (supportsEffort && level) args.push('--effort', level);
  return { args, level };
};

export const resolveAntigravityEffort = ({ think, thinkingBudget, model }) => {
  const level = normalizeThinkLevel(think);
  if (level === 'auto') throw new Error('--think auto is not supported by antigravity');
  let effort = null;
  if (level === 'minimal') effort = 'low';
  else if (level === 'ultra' || level === 'max') effort = 'max';
  else if (ANTIGRAVITY_MODEL_TIERS.includes(level)) effort = level;
  else {
    const budget = Number(thinkingBudget);
    if (budget > 0) {
      if (budget <= 4_096) effort = 'low';
      else if (budget <= 8_192) effort = 'medium';
      else if (budget <= 16_384) effort = 'high';
      else effort = budget <= 32_768 ? 'xhigh' : 'max';
    }
  }
  return effort === 'max' && parseAntigravityModelId(model) ? 'xhigh' : effort;
};

// Older Docker images forward max verbatim even for models that use xhigh.
export const needsAntigravityXhighForwarding = (model, options) => resolveAntigravityEffort({ ...options, model }) === 'xhigh' && resolveAntigravityEffort({ ...options, model: undefined }) === 'max';

export const validateAntigravityEffort = ({ model, mappedModel, effort, liveModelIds, useRouter }) => {
  const parsed = parseAntigravityModelId(mappedModel);
  if (effort && parsed?.tier && effort !== parsed.tier) {
    return { valid: false, message: `Antigravity model "${model}" selects ${parsed.tier} effort and conflicts with the requested ${effort} effort.` };
  }
  if (effort && liveModelIds.length && !useRouter && !parsed?.tier) {
    const tiers = new Set(
      liveModelIds
        .map(id => parseAntigravityModelId(id))
        .filter(entry => entry?.base.toLowerCase() === mappedModel.toLowerCase())
        .map(entry => entry.tier)
    );
    const supported = ANTIGRAVITY_MODEL_TIERS.filter(tier => tiers.has(tier));
    const message = supported.length ? `supports these efforts: ${supported.join(', ')}` : 'does not support --effort';
    return { valid: false, message: `Antigravity model "${model}" ${message}. Requested effort: ${effort}.` };
  }
  return null;
};

export const formatAntigravityFrame = content => JSON.stringify({ event: 'user', message: { content } }) + '\n';
export function buildAntigravityProviderSettings({ model, env }) {
  const formal = isFormalAiModel(model);
  if (!formal && !env.GEMINI_API_KEY) return {};
  const settings = { modelProvider: 'gemini' };
  if (formal) settings.customModelsConfig = { customModels: { [FORMAL_AI_MODEL_ALIAS]: { modelName: FORMAL_AI_MODEL_ALIAS, toolFormatterType: 'TOOL_FORMATTER_TYPE_NONE' } } };
  return settings;
}

const planningDenyRules = ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*/*)', 'unsandboxed(*)'];

export function buildAntigravityPlanningInvocation({ model, userPrompt, schema, env, effort }) {
  const settings = { ...buildAntigravityProviderSettings({ model, env }), allowNonWorkspaceAccess: false, toolPermission: 'strict', permissions: { deny: planningDenyRules } };
  const args = ['--disable-slash-commands', '--settings', JSON.stringify(settings), '--input-format', 'stream-json', '--output-format', 'stream-json'];
  args.push(...buildAntigravityModelArgs(model, effort).args);
  if (schema) args.push('--json-schema', JSON.stringify(schema));
  return { command: env.ANTIGRAVITY_PATH || 'agy', args, input: formatAntigravityFrame(userPrompt), format: 'duplex', env: { ...env, ...ANTIGRAVITY_HEADLESS_ENV } };
}
