/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectCodexBoundaries } from '../src/codex.diagnostics.lib.mjs';
import { buildSessionBudgetStatsData } from '../src/solve.results.lib.mjs';
import { buildBudgetStatsString } from '../src/claude.budget-stats.lib.mjs';

async function render(argv, tokenUsage) {
  const stats = await buildSessionBudgetStatsData({ argv: { attachLogs: true, tokensBudgetStats: true, ...argv }, pricingInfo: { tokenUsage } });
  return buildBudgetStatsString(stats.tokenUsage);
}

test('log reports the requested and applied Claude settings and unknown values', async () => {
  const log = await render({ tool: 'claude', subSessionSize: '500k', _compaction: { window: 200000, pct: 90, capped: true } });
  assert.match(log, /500k .*--sub-session-size.*CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000.*CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=90.*pricing-tier cap.*180000/);
  assert.match(await render({ tool: 'codex' }), /requested default.*model_auto_compact_token_limit=unknown.*auto_compact_token_limit=unknown.*Partial/);
});

for (const count of [0, 1, 2])
  test('Codex rollout with ' + count + ' compactions and no debug output', async t => {
    const codexHome = await mkdtemp(join(tmpdir(), 'rollout-4308-'));
    t.after(() => rm(codexHome, { recursive: true, force: true }));
    const threadId = 'abcdefgh';
    await mkdir(join(codexHome, 'sessions'));
    const rows = [{ type: 'compacted', timestamp: new Date(0) }];
    for (let i = 1; i <= count + 1; i++) {
      const timestamp = new Date(1000 * i);
      rows.push({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: i * 12, cached_input_tokens: i * 2, output_tokens: i * 3 } } } });
      if (i <= count) rows.push({ timestamp, type: 'compacted' }, { timestamp, type: 'event_msg', payload: { type: 'context_compacted' } });
    }
    await writeFile(join(codexHome, 'sessions', 'rollout-test-' + threadId + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
    const usage = { inputTokens: 10 * (count + 1), cacheReadTokens: 2 * (count + 1), outputTokens: 3 * (count + 1), stepCount: 1, compactifications: [] };
    await collectCodexBoundaries(usage, { codexHome, threadId, since: 500 });
    assert.equal(usage.compactifications.length, count);
    const log = await render({ tool: 'codex', subSessionSize: '50%', _compaction: { limit: 100000 } }, usage);
    assert.match(log, /50%.*model_auto_compact_token_limit=100000.*model window/);
    if (count) {
      assert.equal(usage.subSessions.length, count + 1);
      for (let i = 1; i <= count + 1; i++) assert.ok(log.includes(i + '. 10 input tokens, 3 output tokens'), log);
    } else assert.match(log, /Partial.*no recorded compactions/);
    assert.match(log, /Total:/);
  });

test('diagnostic boundary estimates conserve totals without rollout or model limits', async () => {
  const usage = { inputTokens: 11, outputTokens: 7, autoCompactTokenLimit: 6, stepCount: 1, compactifications: [{ source: 'codex.responses.compact' }] };
  await collectCodexBoundaries(usage, {});
  const log = await render({ tool: 'codex', subSessionSize: '150k', _subSessionExplicit: false, _compaction: { limit: 150000 } }, usage);
  assert.match(log, /150k \(default\).*limit=150000.*auto_compact_token_limit=6.*Estimated/);
  assert.match(log, /1\. ~6 input tokens, 3 output tokens[\s\S]*2\. ~5 input tokens, 4 output tokens[\s\S]*Total: 11 input tokens, 7 output tokens/);
});
