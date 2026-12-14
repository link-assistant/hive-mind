/**
 * Shared command-argument helpers for the Telegram bot.
 *
 * Kept outside the entry point so the validation and locale propagation can be
 * exercised without booting Telegraf (issue #2198).
 */
import { isFormalAiModel, resolveConfiguredCodexFallbackModel, validateClaudeSubAgentModelName, validateModelName, validateRuntimeModelName } from './models/index.mjs';
import { getConfiguredCodexProvider } from './models/codex-provider.mjs';
import { hasUseRouterFlag } from './router-isolation.lib.mjs';

/**
 * Validate model-related flags in an argument array.
 *
 * @param {string[]} args
 * @param {string} [tool]
 * @returns {string|null} Validation error, or null when the flags are valid
 */
export function validateModelInArgs(args, tool = 'claude') {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--model' || args[i] === '-m') {
      if (i + 1 < args.length) {
        const validation = validateModelName(args[i + 1], tool);
        if (!validation.valid) return validation.message;
      }
    } else if (args[i].startsWith('--model=')) {
      const validation = validateModelName(args[i].substring('--model='.length), tool);
      if (!validation.valid) return validation.message;
    } else if (args[i] === '--sub-agent-model' || args[i].startsWith('--sub-agent-model=')) {
      const modelName = args[i] === '--sub-agent-model' ? args[i + 1] : args[i].substring('--sub-agent-model='.length);
      if (!modelName) continue;
      if (tool !== 'claude') return `--sub-agent-model is only supported with --tool claude (current tool: ${tool})`;
      const validation = validateClaudeSubAgentModelName(modelName);
      if (!validation.valid) return `Invalid --sub-agent-model: ${validation.message}`;
    }
  }
  return null;
}

/** Runtime-aware counterpart used before Telegram queues a work session. */
export async function validateRuntimeModelInArgs(args, tool = 'claude', { includeFallback = true, ...options } = {}) {
  const end = args.includes('--') ? args.indexOf('--') : args.length;
  const useRouter = hasUseRouterFlag(args.slice(0, end));
  const flags = [];
  for (let index = 0; index < end; index++) {
    const match = /^(--model|-m|--worker-model|--fallback-model|--sub-agent-model)(?:=(.*))?$/u.exec(args[index]);
    if (!match) continue;
    const [, name, inline] = match;
    const valueIndex = inline === undefined ? index + 1 : index;
    const value = inline ?? args[valueIndex];
    if (inline === undefined && (valueIndex >= end || value?.startsWith('-'))) continue;
    flags.push({ name, value, valueIndex, prefix: inline === undefined ? '' : `${name}=` });
    index = valueIndex;
  }

  const primary = flags.findLast(({ name }) => ['--model', '-m', '--worker-model'].includes(name));
  const modelOptions = { useRouter, deferCodexAvailability: true, ...options };
  if (tool.toLowerCase() === 'codex' && modelOptions.availableModels === undefined && modelOptions.codexProvider === undefined) {
    modelOptions.codexProvider = isFormalAiModel(primary?.value) ? null : await getConfiguredCodexProvider(modelOptions);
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
    if (isFallback && !codexProvider) continue;
    // eslint-disable-next-line no-await-in-loop -- stops at the first invalid model flag
    const validation = await validateRuntimeModelName(value, tool, { ...modelOptions, providerOnly: Boolean(codexProvider && isFallback) });
    if (!validation.valid) return validation.message;
    if (codexProvider) updates.push({ valueIndex, value: `${prefix}${validation.mappedModel}` });
    if (!isFallback) selectedModel = validation.mappedModel;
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
  for (const arg of args) {
    const flag = arg.startsWith('--') ? arg.split('=')[0] : null;
    if (flag && langFlags.has(flag)) return args;
  }
  return [...args, '--language', locale];
}
