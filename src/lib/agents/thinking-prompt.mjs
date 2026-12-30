#!/usr/bin/env node
import { promptText, localizePromptConstant } from '../prompts/prompt-text.mjs';

import { getTokensToThinkingLevel, supportsEffortLevel, supportsThinkingBudget } from '../config/config.mjs';
import { defaultModels, mapModelForTool } from '../../models/index.mjs';

export const THINK_PROMPT_MESSAGES = Object.freeze({
  minimal: promptText('prompt.templates.thinking-prompt.THINK_PROMPT_MESSAGES.text1', {}, { locale: 'en' }),
  low: promptText('prompt.templates.thinking-prompt.THINK_PROMPT_MESSAGES.text2', {}, { locale: 'en' }),
  medium: promptText('prompt.templates.thinking-prompt.THINK_PROMPT_MESSAGES.text3', {}, { locale: 'en' }),
  high: promptText('prompt.templates.thinking-prompt.THINK_PROMPT_MESSAGES.text4', {}, { locale: 'en' }),
  xhigh: promptText('prompt.templates.thinking-prompt.THINK_PROMPT_MESSAGES.text5', {}, { locale: 'en' }),
  ultra: promptText('prompt.templates.thinking-prompt.THINK_PROMPT_MESSAGES.text6', {}, { locale: 'en' }),
  max: promptText('prompt.templates.thinking-prompt.THINK_PROMPT_MESSAGES.text7', {}, { locale: 'en' }),
});

export const isClaudeLikeModel = model => {
  if (!model) return false;
  const normalized = String(model).toLowerCase();
  return normalized === 'opusplan' || normalized.includes('claude') || normalized.startsWith('anthropic/');
};

export const resolvePromptModelForTool = (tool = 'claude', model) => {
  const selectedModel = model || defaultModels[tool];
  return selectedModel ? mapModelForTool(tool, selectedModel) : null;
};

export const toolSupportsStructuredThinkingBudget = ({ tool = 'claude', claudeVersion, thinkingBudgetClaudeMinimumVersion } = {}) => {
  if (tool === 'claude') {
    return supportsThinkingBudget(claudeVersion || '0.0.0', thinkingBudgetClaudeMinimumVersion || '2.1.12');
  }

  // Codex maps --think/--thinking-budget to model_reasoning_effort instead of prompt text.
  return tool === 'codex' || tool === 'antigravity';
};

const promptLevel = (tool, argv) => (tool === 'claude' && argv?.thinkingBudget !== undefined && (!argv.think || argv.think === 'default') ? getTokensToThinkingLevel(argv.maxThinkingBudget)(argv.thinkingBudget) : argv?.think);

export const shouldAddThinkingPromptInstruction = ({ tool = 'claude', argv, claudeVersion } = {}) => {
  const thinkLevel = promptLevel(tool, argv);
  if (!thinkLevel || !Object.hasOwn(THINK_PROMPT_MESSAGES, thinkLevel)) {
    return false;
  }

  const resolvedModel = resolvePromptModelForTool(tool, argv?.model);
  if (!isClaudeLikeModel(resolvedModel)) {
    return false;
  }

  if (supportsEffortLevel(resolvedModel)) {
    return false;
  }

  return !toolSupportsStructuredThinkingBudget({
    tool,
    claudeVersion,
    thinkingBudgetClaudeMinimumVersion: argv?.thinkingBudgetClaudeMinimumVersion,
  });
};

export const getThinkingPromptInstruction = options => {
  const level = promptLevel(options?.tool ?? 'claude', options?.argv);
  const applied = shouldAddThinkingPromptInstruction(options);
  if (options?.argv?._thinking) options.argv._thinking.level = applied ? `${level} (prompt hint)` : null;
  if (!applied) {
    return undefined;
  }
  return localizePromptConstant(THINK_PROMPT_MESSAGES[level]);
};
