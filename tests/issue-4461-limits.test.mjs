/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatTelegramLimitsMessage, parseLimitsOptions } from '../src/lib/telegram/commands/telegram-limits-command.mjs';
import { getAllCachedLimits } from '../src/lib/limits/index.mjs';
import { QUEUE_TOOLS } from '../src/lib/queue/work.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';

function render(text, data = {}, locale = 'en') {
  const queue = new SolveQueue({ autoStart: false });
  queue.queues.agent.push({});
  queue.getExternalProcessingSnapshot = async () => ({ byTool: { gemini: 2 }, paused: [] });
  return formatTelegramLimitsMessage(data, queue, { locale, ...parseLimitsOptions(text) });
}

test('select every registered queue, including an inactive one, independently of detail', async () => {
  for (const tool of QUEUE_TOOLS)
    for (const flag of ['', '--detailed']) {
      const text = '/limits@ExampleBot ' + flag + ' ' + tool;
      const message = await render(text, { [tool]: { failureKind: 'auth' }, memory: { memory: { scope: 'unavailable' } } });
      assert.match(message, new RegExp(tool + ' \\(pending: ' + (tool === 'agent' ? 1 : 0) + ', processing: ' + (tool === 'gemini' ? 2 : 0)));
      assert.match(message, /Signed out/);
      assert.doesNotMatch(message, /RAM|Disk space|Current time/);
      assert.equal(message.match(/pending:/g).length, 1);
    }
  assert.deepEqual(parseLimitsOptions('/limits AGY --detailed'), { tool: 'antigravity', detailed: true });
  for (const args of ['invalid', '--detail', 'claude codex', '--detailed --detailed']) assert.equal(parseLimitsOptions('/limits ' + args), null);
  assert.deepEqual(await getAllCachedLimits(false, { tool: 'agent' }), {});
  assert.match(await render('/limits agent', {}, 'ru'), /Неизвестно/);
});

test('default filters queues by subscription evidence, keeps exhausted and stale accounts visible', async () => {
  const limits = { claude: { success: true, usage: { allModels: { percentage: 100 } } }, codex: { failureKind: 'temporary', provider: 'codex' }, codexSubscription: { success: true, stale: true, subscription: { planType: 'plus', status: 'active' } }, antigravity: { failureKind: 'auth' } };
  const compact = await render('/limits', limits);
  assert.match(compact, /claude \(pending/);
  assert.match(compact, /codex \(pending/);
  assert.match(compact, /Stale estimate/);
  assert.doesNotMatch(compact, /agent \(|gemini|antigravity/i);
  const detail = await render('/limits --detailed', limits);
  assert.match(detail, /gemini \(pending: 0, processing: 2/);
  assert.match(detail, /Sign-in required/);
  assert.doesNotMatch(await render('/limits', { ...limits, codexSubscription: { success: true, subscription: { status: 'expired' } } }), /codex/i);
});

test('compact figures precede fallback warnings and hide local diagnostics', async () => {
  const limits = { cpu: { cpuLoad: { scope: 'docker', cpuCount: 12, usedCpuCores: 1.84, usagePercentage: 15, loadAvg5: 7, psi: 30, warning: 'VM sample' } }, telegram: { telegramRateLimit: { display: { id: 'group', peak: 9, used: 4, limit: 20, usedPercentage: 20 } } } };
  const compact = await render('/limits', limits);
  assert.match(compact, /CPU\n.*15%.*\n1.84\/12 .*\n⚠️ docker · VM sample/);
  assert.match(compact, /4\/20 requests\nLocal estimate for the busiest group/);
  assert.doesNotMatch(compact, /PSI|load avg|peak|429/);
  assert.match(compact, /RAM\n⚠️ Reading unavailable/);
  assert.match(await render('/limits --detailed', limits), /CPU PSI/);
});

test('incomplete additional meters and malformed balances cannot break the rest of /limits or invent active plans', async () => {
  const { hasDisplayableCodexLimits } = await import('../src/lib/limits/visibility.mjs');
  for (const additionalRateLimits of [{}, [null], [false]]) {
    assert.equal(hasDisplayableCodexLimits({ success: true, additionalRateLimits }), false);
    const response = await render('/limits', { codex: { success: true, additionalRateLimits, usage: { allModels: { percentage: 100 } } } });
    assert.match(response, /codex \(pending/);
    assert.match(response, /100%/);
  }
  for (const credits of [{ unlimited: 'false' }, { balance: '12unknown' }, { balance: [3] }]) {
    assert.equal(hasDisplayableCodexLimits({ success: true, credits }), false);
  }
});

test('invalid or unavailable metadata cannot revive live credentials, invent a price, or publish private budget data', async () => {
  const { previousSamples } = await import('../src/lib/limits/sample-health.mjs');
  const { shouldPublishBudgetStats } = await import('../src/lib/limits/budget-stats-policy.mjs');
  const { getCodexMonthlyPlanUsd, getClaudeMonthlyPlanUsd } = await import('../src/lib/limits/plan-size.mjs');
  const { calculateTimePassedPercentage } = await import('../src/lib/limits/window-format.mjs');
  assert.deepEqual(previousSamples('{'), {});
  assert.deepEqual(previousSamples('{"providerHistory":{"codex":[{"checkedAt":"yesterday"}]}}'), {});
  for (const argv of [null, {}, { tokensBudgetStats: true }, { attachLogs: true }]) assert.equal(shouldPublishBudgetStats(argv), false);
  assert.equal(shouldPublishBudgetStats({ 'tokens-budget-stats': true, 'attach-logs': true }), true);
  assert.equal(getCodexMonthlyPlanUsd('unrecognized', 'pro'), null);
  assert.equal(getClaudeMonthlyPlanUsd({ planType: 'unrecognized', hasSessionWindow: false, weeklyPercentage: 4 }), null);
  assert.equal(calculateTimePassedPercentage('not-a-time', 5), null);
});
