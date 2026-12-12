/**
 * Shared command-argument helpers for the Telegram bot.
 *
 * Kept outside the entry point so the validation and locale propagation can be
 * exercised without booting Telegraf (issue #2198).
 */
import { validateClaudeSubAgentModelName, validateModelName, validateRuntimeModelName } from './models/index.mjs';
import { needsAntigravityXhighForwarding } from './antigravity-runtime.lib.mjs';
import { normalizeThinkLevel } from './think-level.lib.mjs';

const modelFlags = new Set(['--model', '-m']);
const antigravityModelFlags = new Set([...modelFlags, '--worker-model', '--plan-model', '--fallback-model']);

const readOption = (args, index) => {
  const arg = args[index];
  const equals = arg.indexOf('=');
  return equals === -1 ? { flag: arg, value: args[index + 1], valueIndex: index + 1, prefix: '' } : { flag: arg.slice(0, equals), value: arg.slice(equals + 1), valueIndex: index, prefix: arg.slice(0, equals + 1) };
};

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
export async function validateRuntimeModelInArgs(args, tool = 'claude', options = {}) {
  const antigravity = tool === 'antigravity';
  const flags = antigravity ? antigravityModelFlags : modelFlags;
  const models = [];
  let useRouter = false;
  let thinkOption;
  let thinkingBudget;
  const end = args.indexOf('--');
  for (let i = 0; i < args.length; i++) {
    if (i === end) break;
    if (args[i] === '--use-router' || args[i] === '--use-router=true') useRouter = true;
    else if (args[i] === '--no-use-router' || args[i] === '--use-router=false') useRouter = false;
    const option = readOption(args, i);
    if (option.value === undefined || option.valueIndex === end) continue;
    if (flags.has(option.flag) || option.flag === '--sub-agent-model') models.push(option);
    else if (antigravity && option.flag === '--think') thinkOption = option;
    else if (antigravity && option.flag === '--thinking-budget') thinkingBudget = option.value;
    else continue;
    i = option.valueIndex;
  }
  let think;
  try {
    think = normalizeThinkLevel(thinkOption?.value);
  } catch (error) {
    return error.message;
  }
  const modelOptions = { ...options, think, thinkingBudget, useRouter, deferCodexAvailability: true };
  const resolved = [];
  for (const { flag, value, valueIndex, prefix } of models) {
    if (flag === '--sub-agent-model') {
      if (!value) continue;
      if (tool !== 'claude') return `--sub-agent-model is only supported with --tool claude (current tool: ${tool})`;
      const validation = validateClaudeSubAgentModelName(value);
      if (!validation.valid) return `Invalid --sub-agent-model: ${validation.message}`;
    } else {
      // eslint-disable-next-line no-await-in-loop -- stops at the first invalid model flag
      const validation = await validateRuntimeModelName(value, tool, modelOptions);
      if (!validation.valid) return validation.message;
      if (antigravity) resolved.push({ valueIndex, prefix, model: validation.mappedModel });
    }
  }
  for (const { valueIndex, prefix, model } of resolved) args[valueIndex] = prefix + model;
  if (resolved.some(({ model }) => needsAntigravityXhighForwarding(model, modelOptions))) {
    if (thinkOption) args[thinkOption.valueIndex] = thinkOption.prefix + 'xhigh';
    else args.splice(end === -1 ? args.length : end, 0, '--think', 'xhigh');
  }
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
