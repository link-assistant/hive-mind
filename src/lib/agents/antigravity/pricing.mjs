import Decimal from 'decimal.js-light';
import { servedModelPricingInfo } from '../../formal-ai/pricing.mjs';
import { isFormalAiModel } from '../../formal-ai/model.mjs';
import { fetchModelInfo } from '../../models/info.mjs';
import { antigravityModelId } from './runtime.mjs';

const readAntigravityUsage = usage => {
  const counts = {
    inputTokens: usage?.input_tokens,
    outputTokens: usage?.output_tokens,
    thinkingTokens: usage?.thinking_tokens ?? usage?.reasoning_tokens,
    cacheReadTokens: usage?.cache_read_tokens,
  };
  const valid = Object.entries(counts).filter(([, value]) => Number.isSafeInteger(value) && value >= 0);
  return valid.length ? Object.fromEntries(valid) : null;
};

const sumAntigravityUsage = (first, second) => {
  if (!first && !second) return null;
  return {
    inputTokens: (first?.inputTokens ?? 0) + (second?.inputTokens ?? 0),
    outputTokens: (first?.outputTokens ?? 0) + (second?.outputTokens ?? 0),
    thinkingTokens: (first?.thinkingTokens ?? 0) + (second?.thinkingTokens ?? 0),
    cacheReadTokens: (first?.cacheReadTokens ?? 0) + (second?.cacheReadTokens ?? 0),
  };
};

// agy result totals cover the entire conversation, including resumed turns.
// Only completed steps after the most recent snapshot can add to those totals.
export const createAntigravityUsageTracker = () => {
  const totals = {};
  const steps = new Map();
  // A snapshot supersedes only the counters it actually supplies. Remember
  // which step fields it covers, even if that step reported them late.
  const covered = {};
  let sequence = 0;
  return {
    step(step) {
      if (step?.state !== 'DONE' && step?.state !== 'ERROR') return;
      const usage = readAntigravityUsage(step.usage);
      if (!usage) return;
      const id = step.step_id ?? step.id;
      const record = steps.get(id) ?? { sequence: ++sequence, usage: {} };
      if (id != null) steps.set(id, record);
      for (const [key, value] of Object.entries(usage)) {
        if (record.sequence <= covered[key]) continue;
        const prior = record.usage[key] ?? 0;
        if (value < prior) continue;
        totals[key] = (totals[key] ?? 0) + value - prior;
        record.usage[key] = value;
      }
    },
    result(result) {
      for (const [key, value] of Object.entries(readAntigravityUsage(result.usage) ?? {})) {
        if (value < totals[key]) continue;
        totals[key] = value;
        covered[key] = sequence;
      }
    },
    totals: () => (Object.keys(totals).length ? { thinkingTokens: 0, cacheReadTokens: 0, ...totals } : null),
  };
};

export const calculateAntigravityPricing = async (selector, usage) => {
  const tokenUsage = usage && { ...sumAntigravityUsage(null, usage), reasoningTokens: usage.thinkingTokens ?? 0 };
  const servedPricing = servedModelPricingInfo(selector, tokenUsage);
  if (servedPricing) return servedPricing;
  if (!usage) return null;

  const modelId = antigravityModelId(selector);
  if (usage.inputTokens == null || usage.outputTokens == null) return { modelId, tokenUsage: usage, totalCostUSD: null, error: 'Incomplete token usage' };
  if ([usage.inputTokens, usage.outputTokens, tokenUsage.thinkingTokens, tokenUsage.cacheReadTokens].some(count => !Number.isSafeInteger(count) || count < 0)) return { modelId, tokenUsage: usage, totalCostUSD: null, error: 'Invalid token usage' };
  const modelInfo = modelId === 'auto' ? null : await fetchModelInfo(modelId, { preferredProviderIds: ['google'] });
  const base = {
    modelId: modelInfo?.canonical_model_id || modelInfo?.id || modelId,
    modelName: modelInfo?.name || modelId,
    provider: modelInfo?.provider ?? null,
    modelInfo,
    tokenUsage,
    totalCostUSD: null,
  };
  const cost = modelInfo?.cost;
  if (!cost) return { ...base, error: 'Model pricing not found in models.dev' };

  // agy reports uncached input and cached input separately. Its output already includes thinking.
  const reasoning = Math.min(tokenUsage.thinkingTokens, tokenUsage.outputTokens);
  const components = {
    input: [tokenUsage.inputTokens, cost.input],
    output: [tokenUsage.outputTokens - reasoning, cost.output],
    cacheRead: [tokenUsage.cacheReadTokens, cost.cache_read],
    reasoning: [reasoning, cost.reasoning ?? cost.output],
  };
  if (Object.values(components).some(([tokens, rate]) => tokens > 0 && (!Number.isFinite(rate) || rate < 0))) {
    return { ...base, error: 'A reported token type has no rate in models.dev' };
  }
  const breakdown = Object.fromEntries(
    Object.entries(components).map(([key, [tokens, rate]]) => [
      key,
      new Decimal(tokens)
        .mul(tokens ? rate : 0)
        .div(1_000_000)
        .toNumber(),
    ])
  );
  const totalCostUSD = Object.values(breakdown)
    .reduce((sum, amount) => sum.plus(amount), new Decimal(0))
    .toNumber();
  return { ...base, breakdown, totalCostUSD, isFreeModel: cost.input === 0 && cost.output === 0 && totalCostUSD === 0 };
};

export const applyAntigravityPricing = async (result, { model, planningResult, planModel, log }) => {
  const workerUsage = result.resultModelUsage ?? {};
  const planUsage = planningResult?.resultModelUsage ?? {};
  const usageComplete = (result.resultModelUsage || isFormalAiModel(model)) && (!planningResult || planningResult.resultModelUsage || isFormalAiModel(planModel));
  const modelIds = new Set([...Object.keys(workerUsage), ...Object.keys(planUsage)]);
  const modelUsage = Object.fromEntries([...modelIds].map(id => [id, { ...sumAntigravityUsage(workerUsage[id], planUsage[id]), cacheCreationTokens: 0 }]));
  for (const [id, combined] of Object.entries(modelUsage)) {
    for (const field of ['inputTokens', 'outputTokens']) {
      if ([workerUsage[id], planUsage[id]].some(usage => usage && usage[field] == null)) delete combined[field];
    }
  }
  const prices = [];
  let tokenUsage = null;
  for (const [id, usage] of Object.entries(modelUsage)) {
    const pricing = await calculateAntigravityPricing(id, usage);
    prices.push(pricing);
    Object.assign(usage, { modelName: pricing.modelName, modelInfo: pricing.modelInfo ?? null, costUSD: pricing.totalCostUSD });
    tokenUsage = sumAntigravityUsage(tokenUsage, usage);
    if (pricing.modelInfo) {
      const { limit, knowledge } = pricing.modelInfo;
      const details = [limit?.context && `context window ${limit.context.toLocaleString('en-US')} tokens`, knowledge && `knowledge cutoff ${knowledge}`].filter(Boolean);
      await log(`🤖 Antigravity model: ${pricing.modelName} (${pricing.modelId})${details.length ? ` · ${details.join(' · ')}` : ''}`);
    }
    if (pricing.error) await log(`⚠️ Antigravity pricing for ${pricing.modelId}: ${pricing.error}`, { verbose: true });
  }
  if (prices.length === 0) {
    const servedPricing = usageComplete ? servedModelPricingInfo(model) : null;
    if (!servedPricing) return;
    prices.push(servedPricing);
  }
  const totalCostUSD = usageComplete && prices.every(price => price.totalCostUSD !== null) ? prices.reduce((sum, price) => sum.plus(price.totalCostUSD), new Decimal(0)).toNumber() : null;
  const pricingInfo = {
    ...(prices.length === 1 ? prices[0] : {}),
    tokenUsage: tokenUsage && { ...tokenUsage, reasoningTokens: tokenUsage.thinkingTokens },
    totalCostUSD,
    isFreeModel: totalCostUSD === 0 && prices.every(price => price.isFreeModel),
  };
  if (totalCostUSD !== null) {
    const counts = tokenUsage ? ` (${tokenUsage.inputTokens} input, ${tokenUsage.outputTokens} output including ${tokenUsage.thinkingTokens} thinking, ${tokenUsage.cacheReadTokens} cache read)` : '';
    await log(`💰 Antigravity public pricing estimate: $${new Decimal(totalCostUSD).toFixed(6)}${counts}`);
  }
  Object.assign(result, { resultModelUsage: tokenUsage ? modelUsage : null, pricingInfo, publicPricingEstimate: totalCostUSD });
};
