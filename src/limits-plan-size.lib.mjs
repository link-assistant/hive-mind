const CLAUDE_PLAN_PRICES = new Map([
  ['free', 0],
  ['pro', 20],
  ['max5x', 100],
  ['max20x', 200],
  ['ultra', 200],
  ['ultra10x', 200],
]);

const CODEX_PLAN_PRICES = new Map([
  ['free', 0],
  ['plus', 20],
  ['prolite', 100],
  ['pro', 200],
  ['promax', 500],
]);

function normalizePlan(label) {
  if (typeof label !== 'string') return '';
  return label
    .trim()
    .toLowerCase()
    .replace(/^(?:default[_ -]+)?(?:claude|codex|chatgpt)[_ -]+/, '')
    .replace(/[_ -]+/g, '');
}

function planPrice(planPrices, plan) {
  // Some plan labels carry the monthly price, e.g. ChatGPT Pro 500.
  const price = plan.match(/^(?:pro|max|ultra)\$?([1-9]\d*)$/)?.[1];
  if (price && Number.isSafeInteger(Number(price))) return Number(price);
  return planPrices.get(plan);
}

export function getClaudeMonthlyPlanUsd({ rateLimitTier, planType, credentialTier, credentialPlanType, hasSessionWindow, weeklyPercentage } = {}) {
  const reportedPlans = [rateLimitTier, planType].map(normalizePlan);
  const hasReportedMax = reportedPlans.includes('max');
  const storedPlans = [credentialTier, credentialPlanType].map(normalizePlan);
  // A generic live Max label can be refined by a stored Max or Ultra tier.
  const plans = [...reportedPlans, ...storedPlans.filter(plan => !hasReportedMax || /^(?:max|ultra)/.test(plan))];
  for (const plan of plans) {
    const price = planPrice(CLAUDE_PLAN_PRICES, plan);
    if (price !== undefined) return price;
  }

  // Verified Ultra ($200) accounts have only a weekly window. Require a real
  // weekly sample and avoid inferring Ultra for explicit non-Max plan labels.
  const hasGenericMax = plans.includes('max');
  const hasOnlyGenericMetadata = plans.every(plan => !plan || plan === 'unknown' || plan === 'max');
  if (hasOnlyGenericMetadata && hasSessionWindow === false && Number.isFinite(weeklyPercentage)) return 200;
  if (hasGenericMax) return 100;
  return null;
}

export function getCodexMonthlyPlanUsd(planType, ...storedPlanTypes) {
  const plan = normalizePlan(planType);
  // The authenticated usage plan wins. Use cached token claims when the usage
  // response has no plan. A weekly-only window is shared by all Pro tiers.
  if (plan && plan !== 'unknown') return planPrice(CODEX_PLAN_PRICES, plan) ?? null;
  for (const storedPlanType of storedPlanTypes) {
    const price = planPrice(CODEX_PLAN_PRICES, normalizePlan(storedPlanType));
    if (price !== undefined) return price;
  }
  return null;
}
