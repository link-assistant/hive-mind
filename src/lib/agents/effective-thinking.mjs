import { resolveCodexReasoningEffort } from '../codex/runtime/options.mjs';
import { getClaudeEnv, getThinkingLevelToTokens, getTokensToThinkingLevel, resolveClaudeThinkLevel, supportsAdaptiveThinking } from '../config/config.mjs';
import { parseAntigravityModelId, resolveAntigravityEffort } from '../antigravity/runtime.mjs';
import { resolvePromptModelForTool, shouldAddThinkingPromptInstruction } from './thinking-prompt.mjs';
import { mapModelForTool } from '../../models/index.mjs';
import { normalizeThinkLevel } from './think-level.mjs';

// A solve's retries copy argv. Share the latest invocation across those copies,
// including a null result when the provider controls an unknown effort.
export const recordThinking = (argv, level) => {
  if (argv._thinking) argv._thinking.level = level === 'none' ? 'off' : level;
};

export const claudeThinkingLabel = (model, env, maxBudget) => {
  if (env.CLAUDE_CODE_EFFORT_LEVEL) return env.CLAUDE_CODE_EFFORT_LEVEL;
  if (supportsAdaptiveThinking(model)) return 'auto';
  return getTokensToThinkingLevel(maxBudget)(Number(env.MAX_THINKING_TOKENS));
};

export const effectiveThinking = (argv, override = null) => {
  if (argv?._thinking && Object.hasOwn(argv._thinking, 'level')) return argv._thinking.level;
  if (!argv?.tool) return override;
  const { tool, thinkingBudget, maxThinkingBudget } = argv;
  const model = tool === 'antigravity' ? mapModelForTool(tool, argv.model, argv) : resolvePromptModelForTool(tool, argv.model);
  const think = normalizeThinkLevel(argv.think) ?? 'default';
  if (tool === 'codex') {
    const catalogue = argv._codexProvider ? { sources: [{ status: 'ok', models: argv._codexProvider.models }] } : null;
    const { reasoningEffort } = resolveCodexReasoningEffort({ ...argv, model, think }, { catalogue });
    return reasoningEffort === 'none' ? 'off' : reasoningEffort;
  }
  if (tool === 'claude') {
    const thinkLevel = resolveClaudeThinkLevel(model, think, thinkingBudget, maxThinkingBudget);
    const budget = thinkingBudget ?? getThinkingLevelToTokens(maxThinkingBudget)[thinkLevel];
    return claudeThinkingLabel(model, getClaudeEnv({ model, thinkLevel, thinkingBudget: budget, maxBudget: maxThinkingBudget }), maxThinkingBudget);
  }
  if (tool === 'antigravity') return resolveAntigravityEffort({ model, think, thinkingBudget }) ?? parseAntigravityModelId(model)?.tier ?? null;
  if (think === 'auto') throw new Error(`--think auto is not supported by ${tool}`);
  return shouldAddThinkingPromptInstruction({ tool, argv: { ...argv, think } }) ? `${think} (prompt hint)` : null;
};
