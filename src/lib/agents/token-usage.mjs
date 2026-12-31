#!/usr/bin/env node

import Decimal from 'decimal.js-light';
import { sanitizeObjectStrings } from '../logging/sanitize/unicode-sanitization.mjs';
import { parseJsonRecords } from '../runtime/json-stream.mjs';
import { getCumulativeContextInputTokens, getRestoredContextInputTokens } from '../prompts/context-fill.mjs';

export const createTokenFieldAvailability = () => ({
  inputTokens: false,
  outputTokens: false,
  reasoningTokens: false,
  cacheReadTokens: false,
  cacheWriteTokens: false,
});

export const createAgentTokenUsage = () => ({
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalCost: 0,
  stepCount: 0,
  requestedModelId: null,
  respondedModelId: null,
  contextLimit: null,
  outputLimit: null,
  contextFillInputTokens: 0,
  peakContextUsage: 0,
  tokenFieldAvailability: createTokenFieldAvailability(),
});

const addObservedTokenValue = (usage, source, sourceFieldName, targetFieldName) => {
  if (!source || !Object.hasOwn(source, sourceFieldName)) return;
  usage.tokenFieldAvailability ||= createTokenFieldAvailability();
  const value = source[sourceFieldName];
  if (!Number.isSafeInteger(value) || value < 0) return;
  usage.tokenFieldAvailability[targetFieldName] = true;
  usage[targetFieldName] = (usage[targetFieldName] || 0) + value;
};

const getTokenCount = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

export const accumulateAgentStepFinishUsage = (usage, data) => {
  if (!usage || data?.type !== 'step_finish' || !data.part?.tokens) return false;

  const tokens = data.part.tokens;
  usage.stepCount = (usage.stepCount || 0) + 1;
  usage.tokenFieldAvailability ||= createTokenFieldAvailability();

  addObservedTokenValue(usage, tokens, 'input', 'inputTokens');
  addObservedTokenValue(usage, tokens, 'output', 'outputTokens');
  addObservedTokenValue(usage, tokens, 'reasoning', 'reasoningTokens');
  if (tokens.cache) {
    addObservedTokenValue(usage, tokens.cache, 'read', 'cacheReadTokens');
    addObservedTokenValue(usage, tokens.cache, 'write', 'cacheWriteTokens');
  }

  if (Number.isFinite(data.part.cost) && data.part.cost >= 0) {
    usage.totalCost = new Decimal(usage.totalCost || 0).plus(data.part.cost).toNumber();
    // A partial sum or the accumulator's initial zero is not a reported total.
    if (usage.stepCount === 1 || usage.providerTotalCostUSD != null) usage.providerTotalCostUSD = usage.totalCost;
  } else {
    usage.providerTotalCostUSD = null;
  }

  if (data.part.model) {
    if (data.part.model.requestedModelID) usage.requestedModelId = data.part.model.requestedModelID;
    if (data.part.model.respondedModelID) usage.respondedModelId = data.part.model.respondedModelID;
  }

  const stepContextFill = getCumulativeContextInputTokens({
    inputTokens: getTokenCount(tokens.input),
    cacheWriteTokens: getTokenCount(tokens.cache?.write),
  });
  if (stepContextFill > (usage.contextFillInputTokens || 0)) {
    usage.contextFillInputTokens = stepContextFill;
  }

  if (data.part.context) {
    if (data.part.context.contextLimit) usage.contextLimit = data.part.context.contextLimit;
    if (data.part.context.outputLimit) usage.outputLimit = data.part.context.outputLimit;
    const stepContextUsage = getRestoredContextInputTokens({
      inputTokens: getTokenCount(tokens.input),
      cacheWriteTokens: getTokenCount(tokens.cache?.write),
      cacheReadTokens: getTokenCount(tokens.cache?.read),
    });
    if (stepContextUsage > (usage.peakContextUsage || 0)) {
      usage.peakContextUsage = stepContextUsage;
    }
  }

  return true;
};

/**
 * Parse Agent/OpenCode NDJSON output to extract token usage from step_finish events.
 * @param {string} output - Raw JSONL output from the command
 * @returns {Object} Aggregated token usage and cost data
 */
export const parseAgentTokenUsage = output => {
  const usage = createAgentTokenUsage();

  // Issue #2119: records are framed by balanced JSON rather than by newlines,
  // so pretty-printed (multi-line) and concatenated records are counted too.
  for (const record of parseJsonRecords(output)) {
    accumulateAgentStepFinishUsage(usage, sanitizeObjectStrings(record));
  }

  return usage;
};
