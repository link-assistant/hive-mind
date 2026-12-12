import { normalizeThinkLevel } from './think-level.lib.mjs';

// Hive Mind refreshes the binary separately, before starting the task.
export const ANTIGRAVITY_HEADLESS_ENV = Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
export const ANTIGRAVITY_MODEL_TIERS = Object.freeze(['low', 'medium', 'high', 'xhigh']);

export const parseAntigravityModelId = model => {
  const match = /^(gemini-(\d+(?:\.\d+)*)-([a-z][a-z0-9]*(?:-[a-z0-9]+)*?))(?:-(low|medium|high|xhigh))?$/i.exec(model);
  if (!match) return null;
  const [, base, version, family, tier] = match;
  return { base, version, family: family.toLowerCase(), tier: tier?.toLowerCase() };
};

export const resolveAntigravityEffort = ({ think, thinkingBudget, model }) => {
  const level = normalizeThinkLevel(think);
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
