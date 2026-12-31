/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { calculateSessionTokens } from '../src/lib/agents/claude/runtime/session-tokens.mjs';
import { calculateModelCost } from '../src/lib/agents/claude/runtime/cost.mjs';
import { captureAnthropicResultCost } from '../src/lib/agents/claude/pricing/cost-accumulator.mjs';
import { getServerToolPrice } from '../src/lib/agents/claude/pricing/server-tool-pricing.mjs';
import { calculateAntigravityPricing } from '../src/lib/agents/antigravity/pricing.mjs';

test('a missing price differs from an explicit free rate', () => {
  for (const field of ['inputTokens', 'outputTokens', 'cacheCreationTokens', 'cacheReadTokens', 'cacheCreation1hTokens']) {
    for (const cost of [null, {}, { input: -1, output: -2, cache_read: -1, cache_write: -2 }]) {
      assert.equal(calculateModelCost({ [field]: 100 }, { cost }), null, field);
    }
  }
  assert.equal(calculateModelCost({ inputTokens: 1 }, { cost: { input: 0 } }), 0);
  assert.equal(getServerToolPrice('unknown'), null);
  assert.equal(getServerToolPrice('web_fetch'), 0);
});

test('session total needs complete pricing and intact usage records', async t => {
  const homeDir = await mkdtemp(join(tmpdir(), 'session-usage-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const dir = join(homeDir, '.claude/projects/-work');
  await mkdir(dir, { recursive: true });
  const row = model => JSON.stringify({ message: { model, usage: { input_tokens: 1000, output_tokens: 200 } } });
  const read = async (rows, result = null) => {
    await writeFile(join(dir, 'sample.jsonl'), rows.join('\n'));
    return calculateSessionTokens('sample', '/work', result, { homeDir, fetchModelInfo: async id => (id === 'priced' ? { cost: { input: 1, output: 5 } } : null) });
  };
  const rows = [row('priced'), row('unknown')];
  const partial = await read(rows);
  assert.equal(partial.totalCostUSD, null);
  assert.equal(partial.modelUsage.priced.costUSD, 0.002);
  assert.equal((await read(rows, { unknown: { costUSD: 0.01, inputTokens: 1000, outputTokens: 200 } })).totalCostUSD, 0.012);
  assert.equal((await read(rows, { unknown: { costUSD: -1 } })).totalCostUSD, null);
  assert.equal((await read(rows, { unknown: { costUSD: 0.01, inputTokens: 1, outputTokens: 1 } })).totalCostUSD, null);
  const damaged = await read([row('priced'), '{']);
  assert.equal(damaged.totalCostUSD, null);
  assert.equal(damaged.invalidEntries, 1);
  assert.equal(damaged.inputTokens, 1000);
});

test('invalid provider values cannot become charges or interrupt result handling', async () => {
  const warnings = [];
  for (const value of [-1, Infinity, 'invalid']) {
    assert.equal(await captureAnthropicResultCost({ data: { total_cost_usd: value, subtype: 'success' }, log: async text => warnings.push(text) }), null);
    assert.equal((await calculateAntigravityPricing('auto', { inputTokens: value, outputTokens: 3 })).totalCostUSD, null);
  }
  assert.equal(warnings.length, 3);
});

test('router fallback discards unverified provider charges and free labels', async () => {
  const { applyServedModelPricing } = await import('../src/lib/formal-ai/pricing.mjs');
  const { buildCostInfoString } = await import('../src/lib/github/cost-info.mjs');
  for (const [servedModels, baseUrl] of [
    [['unknown'], 'https://router.example.test'],
    [['formal-ai', 'unknown'], 'https://router.example.test'],
    [['formal-ai', 'unknown'], null],
  ]) {
    const priced = applyServedModelPricing({ tool: 'claude', model: 'formal-ai', servedModels, baseUrl, pricingInfo: { providerTotalCostUSD: 10, opencodeCost: 9, isFreeModel: true, isOpencodeFreeModel: true }, resultModelUsage: { unknown: { costUSD: 2 } } });
    assert.equal(priced.publicPricingEstimate, null);
    assert.equal(priced.resultModelUsage.unknown.costUSD, undefined);
    const report = buildCostInfoString(priced.publicPricingEstimate, priced.anthropicTotalCostUSD, priced.pricingInfo);
    assert.match(report, /unknown/);
    assert.doesNotMatch(report, /\$|Free model/);
  }
});
test('a malformed price cannot crash a PR comment or imply a known bill', async () => {
  const { buildCostInfoString } = await import('../src/lib/github/cost-info.mjs');
  for (const cost of [-1, 'not-a-cost', Infinity, NaN]) {
    const report = buildCostInfoString(cost, cost, { modelName: 'unknown', tokenUsage: { outputTokens: 1 } });
    assert.match(report, /estimate: unknown/);
    assert.doesNotMatch(report, /\$|\b0 input/);
  }
});
