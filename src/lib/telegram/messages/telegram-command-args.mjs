/**
 * Shared command-argument helpers for the Telegram bot.
 *
 * Kept outside the entry point so the validation and locale propagation can be
 * exercised without booting Telegraf (issue #2198).
 */
import { optionEnd } from '../../cli/argument-normalization.mjs';
import { applyCodexDeploymentDefault } from '../../models/args.mjs';
import { DEFAULT_TOOL } from '../../agents/default-tool.mjs';
import { isFormalAiModel, resolveConfiguredCodexFallbackModel, validateClaudeSubAgentModelName, validateModelName, validateRuntimeModelName } from '../../../models/index.mjs';
import { getConfiguredCodexProvider } from '../../../models/codex-provider.mjs';
import { hasUseRouterFlag } from '../../router/isolation.mjs';
import { needsAntigravityXhighForwarding } from '../../agents/antigravity/runtime.mjs';
import { normalizeThinkLevel } from '../../agents/think-level.mjs';

/**
 * Validate model-related flags in an argument array.
 *
 * @param {string[]} args
 * @param {string} [tool]
 * @returns {string|null} Validation error, or null when the flags are valid
 */
export function validateModelInArgs(args, tool = DEFAULT_TOOL) {
  const end = optionEnd(args);
  for (let i = 0; i < end; i++) {
    if (args[i] === '--model' || args[i] === '-m') {
      if (i + 1 < end) {
        const validation = validateModelName(args[i + 1], tool);
        if (!validation.valid) return validation.message;
      }
    } else if (args[i].startsWith('--model=')) {
      const validation = validateModelName(args[i].substring('--model='.length), tool);
      if (!validation.valid) return validation.message;
    } else if (args[i] === '--sub-agent-model' || args[i].startsWith('--sub-agent-model=')) {
      const modelName = args[i] === '--sub-agent-model' ? (i + 1 < end ? args[i + 1] : undefined) : args[i].substring('--sub-agent-model='.length);
      if (!modelName) continue;
      if (tool !== 'claude') return `--sub-agent-model is only supported with --tool claude (current tool: ${tool})`;
      const validation = validateClaudeSubAgentModelName(modelName);
      if (!validation.valid) return `Invalid --sub-agent-model: ${validation.message}`;
    }
  }
  return null;
}

/** Runtime-aware counterpart used before Telegram queues a work session. */
export async function validateRuntimeModelInArgs(args, tool = DEFAULT_TOOL, { includeFallback = true, ...options } = {}) {
  applyCodexDeploymentDefault(args, tool, options.env);
  const end = optionEnd(args);
  const useRouter = hasUseRouterFlag(args.slice(0, end));
  const antigravity = tool === 'antigravity';
  let thinkOption;
  let thinkingBudget;
  const flags = [];
  for (let index = 0; index < end; index++) {
    const match = /^(--model|-m|--worker-model|--fallback-model|--sub-agent-model|--plan-model|--think|--thinking-budget)(?:=(.*))?$/u.exec(args[index]);
    if (!match) continue;
    const [, name, inline] = match;
    const valueIndex = inline === undefined ? index + 1 : index;
    const value = inline ?? args[valueIndex];
    if (inline === undefined && (valueIndex >= end || value?.startsWith('-'))) continue;
    const option = { name, value, valueIndex, prefix: inline === undefined ? '' : `${name}=` };
    if (name === '--think') thinkOption = option;
    else if (name === '--thinking-budget') thinkingBudget = value;
    else if (antigravity || name !== '--plan-model') flags.push(option);
    index = valueIndex;
  }

  const primary = flags.findLast(({ name }) => ['--model', '-m', '--worker-model'].includes(name));
  const modelOptions = { useRouter, deferCodexAvailability: true, ...options };
  if (tool.toLowerCase() === 'codex' && modelOptions.availableModels === undefined && modelOptions.codexProvider === undefined) {
    modelOptions.codexProvider = isFormalAiModel(primary?.value) ? null : await getConfiguredCodexProvider(modelOptions);
  }
  if (antigravity) {
    try {
      modelOptions.think = normalizeThinkLevel(thinkOption?.value);
      modelOptions.thinkingBudget = thinkingBudget;
    } catch (error) {
      return error.message;
    }
  }
  const { codexProvider } = modelOptions;
  const updates = [];
  let selectedModel;
  for (const { name, value, valueIndex, prefix } of flags) {
    if (name === '--sub-agent-model') {
      if (!value) continue;
      if (tool !== 'claude') return `--sub-agent-model is only supported with --tool claude (current tool: ${tool})`;
      const validation = validateClaudeSubAgentModelName(value);
      if (!validation.valid) return `Invalid --sub-agent-model: ${validation.message}`;
      continue;
    }
    const isFallback = name === '--fallback-model';
    if (isFallback && !codexProvider && !antigravity) continue;
    // eslint-disable-next-line no-await-in-loop -- stops at the first invalid model flag
    const validation = await validateRuntimeModelName(value, tool, { ...modelOptions, providerOnly: Boolean(codexProvider && isFallback) });
    if (!validation.valid) return validation.message;
    if (codexProvider || antigravity) updates.push({ model: validation.mappedModel, valueIndex, value: `${prefix}${validation.mappedModel}` });
    if (!isFallback) selectedModel = validation.mappedModel;
  }

  if (antigravity) {
    for (const { valueIndex, value } of updates) args[valueIndex] = value;
    if (updates.some(({ model }) => needsAntigravityXhighForwarding(model, modelOptions))) {
      if (thinkOption) args[thinkOption.valueIndex] = thinkOption.prefix + 'xhigh';
      else args.splice(end, 0, '--think', 'xhigh');
    }
    return null;
  }
  if (!codexProvider) return null;
  const extra = [];
  if (!primary) {
    const validation = await validateRuntimeModelName('default', 'codex', modelOptions);
    if (!validation.valid) return validation.message;
    selectedModel = validation.mappedModel;
    extra.push('--model', selectedModel);
  }
  if (includeFallback && !flags.some(({ name }) => name === '--fallback-model')) {
    // Pin the primary when no alternative is advertised so older workers cannot choose a stock fallback.
    extra.push('--fallback-model', resolveConfiguredCodexFallbackModel(codexProvider, selectedModel) ?? selectedModel);
  }
  for (const { valueIndex, value } of updates) args[valueIndex] = value;
  args.splice(end, 0, ...extra);
  return null;
}

/** Append the user's locale unless any supported language flag is explicit. */
export function injectLanguageIfMissing(args, locale) {
  if (!locale || !Array.isArray(args)) return args;
  const langFlags = new Set(['--language', '--ui-language', '--work-language']);
  const end = optionEnd(args);
  for (const arg of args.slice(0, end)) {
    const flag = arg.startsWith('--') ? arg.split('=')[0] : null;
    if (flag && langFlags.has(flag)) return args;
  }
  return [...args.slice(0, end), '--language', locale, ...args.slice(end)];
}

export function getCommandTool(args) {
  let tool = DEFAULT_TOOL;
  const end = optionEnd(args);
  for (let i = 0; i < end; i++) {
    if (args[i] === '--tool' && i + 1 < end) tool = args[i + 1];
    else if (args[i].startsWith('--tool=')) tool = args[i].slice('--tool='.length);
  }
  return tool;
}
