#!/usr/bin/env node

import Decimal from 'decimal.js-light';

const formatTokenCount = value => (Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString() : 'unknown');
const validCost = value => (Number.isFinite(value) && value >= 0 ? value : null);

const isObservedTokenField = (usage, fieldName) => {
  const value = usage?.[fieldName];
  if (Number.isFinite(value) && value > 0) return true;
  if (usage?.tokenFieldAvailability?.[fieldName] === true) return true;
  if (Array.isArray(usage?.availableTokenFields) && usage.availableTokenFields.includes(fieldName)) return true;
  return false;
};

const buildTokenUsageString = tokenUsage => {
  const parts = [`${formatTokenCount(tokenUsage.inputTokens)} input`, `${formatTokenCount(tokenUsage.outputTokens)} output`];
  if (isObservedTokenField(tokenUsage, 'reasoningTokens')) parts.push(`${formatTokenCount(tokenUsage.reasoningTokens)} reasoning`);
  if (isObservedTokenField(tokenUsage, 'cacheReadTokens')) parts.push(`${formatTokenCount(tokenUsage.cacheReadTokens)} cache read`);
  if (isObservedTokenField(tokenUsage, 'cacheWriteTokens')) parts.push(`${formatTokenCount(tokenUsage.cacheWriteTokens)} cache write`);
  return `\n- Token usage: ${parts.join(', ')}`;
};

/** The session's price is known to be $0.00 (a free model priced as itself, not via a base model). */
export const isFreeModelPricing = pricingInfo => Boolean(pricingInfo?.isFreeModel && !pricingInfo?.baseModelName);

// Compare the displayed amounts so the difference also agrees with what readers see.
export function formatCost(publicCost, providerCost, pricingInfo, { markdown = false, includeTokenUsage = false } = {}) {
  const free = isFreeModelPricing(pricingInfo);
  const estimate = validCost(publicCost) ?? (free ? 0 : null);
  const reported = validCost(providerCost ?? pricingInfo?.providerTotalCostUSD ?? pricingInfo?.opencodeCost);
  const hasPricing = pricingInfo?.modelName || pricingInfo?.tokenUsage || pricingInfo?.isOpencodeFreeModel;
  if (estimate == null && reported == null && !hasPricing) return '';
  const amount = value => new Decimal(value).toFixed(6);
  const price = estimate == null ? null : amount(estimate);
  const charge = reported == null ? null : amount(reported);
  const freeLabel = '$0.00 (Free model)';
  const heading = markdown ? '\n\n### 💰 ' : '\n   💰 ';
  const bullet = markdown ? '\n- ' : '\n      ';
  const tokens = includeTokenUsage && pricingInfo?.tokenUsage ? buildTokenUsageString(pricingInfo.tokenUsage) : '';
  if (charge != null && charge === price) {
    const total = charge === '0.000000' && (free || pricingInfo?.isOpencodeFreeModel) ? freeLabel : `$${charge}`;
    return heading + 'Cost: ' + (markdown ? `**${total}**` : total);
  }

  const original = pricingInfo?.originalProvider;
  const basis = original && price != null ? ` (based on ${original}${pricingInfo.baseModelName ? ' ' + pricingInfo.baseModelName : ''} prices)` : '';
  const publicLabel = price == null ? 'unknown' : free && price === '0.000000' ? freeLabel : `$${price}`;
  if (charge == null && price != null) {
    const source = publicLabel === freeLabel ? '' : ' (public pricing)' + basis;
    return heading + `Cost estimation: ${publicLabel}${source}` + tokens;
  }

  let summary = heading + (markdown ? '**Cost estimation:**' : 'Cost estimation:');
  summary += bullet + `Public pricing estimate: ${publicLabel}${basis}`;
  if (charge != null) {
    const provider = providerCost != null ? 'Anthropic' : pricingInfo.providerTotalCostUSD != null ? pricingInfo.provider || 'provider' : 'OpenCode Zen';
    const value = charge === '0.000000' && pricingInfo?.isOpencodeFreeModel ? freeLabel : `$${charge}`;
    summary += bullet + `Calculated by ${provider}: ${value}`;
    if (price != null) {
      const diff = new Decimal(charge).minus(price);
      const pct = new Decimal(price).gt(0) ? diff.div(price).mul(100) : null;
      const percent = pct ? ` (${pct.gt(0) ? '+' : ''}${pct.toFixed(2)}%)` : '';
      summary += bullet + `⚠️ Difference: $${diff.toFixed(6)}${percent}`;
    }
  }
  return summary + tokens;
}

export const buildCostInfoString = (totalCostUSD, anthropicTotalCostUSD, pricingInfo, options = {}) => formatCost(totalCostUSD, anthropicTotalCostUSD, pricingInfo, { markdown: true, includeTokenUsage: options.includeTokenUsage !== false });
