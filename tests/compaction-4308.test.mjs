/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compactionReport } from '../src/lib/logging/compaction-report.mjs';
import { collectCodexBoundaries, parseCodexDiagnosticLine } from '../src/lib/agents/codex/runtime/diagnostics.mjs';
import { buildSessionBudgetStatsData } from '../src/lib/github/solve/results.mjs';
import { buildBudgetStatsString } from '../src/lib/agents/claude/runtime/budget-stats.mjs';

async function render(argv, tokenUsage) {
  const stats = await buildSessionBudgetStatsData({ argv: { attachLogs: true, tokensBudgetStats: true, ...argv }, pricingInfo: { tokenUsage } });
  const report = buildBudgetStatsString(stats.tokenUsage);
  assert.doesNotMatch(report, /auto_compact_token_limit|CLAUDE_\w+|vendor diagnostic|Rollout boundaries|Partial sub-session|compressionThreshold|autoCompactThreshold/i);
  return report;
}

test('compaction reports distinguish requests, settings, caps and observed thresholds', async () => {
  const format = (tool, subSessionSize, settings, observed) => compactionReport({ tool, subSessionSize, _compaction: settings }, { autoCompactTokenLimit: observed });
  assert.equal(format('codex', '150k', { limit: '150000' }, 150000), 'Auto-compaction at 150k tokens');
  assert.equal(format('codex', '150k', { limit: 150000 }, 120000), '⚠️ Auto-compaction: requested 150k tokens, observed 120k tokens');
  assert.equal(format('codex', '150k', { limit: 140000 }, 150000), '⚠️ Auto-compaction: requested 150k tokens, configured 140k tokens, observed 150k tokens');
  assert.equal(format('codex', 'default', {}, 150000), 'Auto-compaction at 150k tokens');
  assert.equal(format('claude', '75%', { window: '200000', pct: '75' }), 'Auto-compaction at 150k tokens (configured)');
  assert.match(await render({ tool: 'claude', subSessionSize: '500k', _compaction: { window: 200000, pct: 90, capped: true } }), /⚠️ Auto-compaction: requested 500k tokens, configured 180k tokens .pricing-tier cap/);
  for (const tool of ['gemini', 'qwen']) {
    assert.equal(format(tool, '50%', { window: 300000, fraction: 0.5 }), 'Auto-compaction at 150k tokens (configured)');
    assert.match(format(tool, '75%', { window: 300000, fraction: 0.5 }), /⚠️.*requested 225k tokens, configured 150k tokens/);
  }
  for (const tool of ['agent', 'agent-commander', 'opencode', 'antigravity', 'codex', 'claude']) {
    assert.equal(format(tool, 'invalid input', {}), 'Auto-compaction threshold unknown');
    assert.equal(format(tool, '150k', {}), 'Auto-compaction requested at 150k tokens, threshold unknown');
    assert.equal(format(tool, '50%', {}), 'Auto-compaction requested at 50%, threshold unknown');
  }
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
    assert.match(log, /Auto-compaction at 100k tokens .configured/);
    if (count) {
      assert.equal(usage.subSessions.length, count + 1);
      for (let i = 1; i <= count + 1; i++) assert.ok(log.includes(i + '. 10 input tokens, 3 output tokens'), log);
    } else assert.doesNotMatch(log, /sub-sessions/);
    assert.match(log, /Total:/);
  });

test('diagnostic boundary estimates conserve totals without rollout or model limits', async () => {
  const usage = { inputTokens: 11, outputTokens: 7, autoCompactTokenLimit: 6, stepCount: 1, compactifications: [{ source: 'codex.responses.compact' }] };
  await collectCodexBoundaries(usage, {});
  const log = await render({ tool: 'codex', subSessionSize: '150k', _subSessionExplicit: false, _compaction: { limit: 150000 } }, usage);
  assert.match(log, /⚠️ Auto-compaction: requested 150k tokens, observed 6 tokens/);
  assert.match(log, /1\. ~6 input tokens, 3 output tokens[\s\S]*2\. ~5 input tokens, 4 output tokens[\s\S]*Total: 11 input tokens, 7 output tokens/);
});

test('hive-runners#23 reports four segments for three boundaries shared by rollout and diagnostics', async t => {
  const codexHome = await mkdtemp(join(tmpdir(), 'rollout-4343-'));
  t.after(() => rm(codexHome, { recursive: true, force: true }));
  const threadId = '2fad33cc-2e3e-49e9-8d7c-9782c8e1bdd3';
  await mkdir(join(codexHome, 'sessions'));
  // Exact turn totals from gist 7688a2b878fad3970b4cbfd89964bfec. Reconstruct
  // representative deltas from the four rounded rows in the published report.
  const usage = { inputTokens: 538644, cacheReadTokens: 20337333, outputTokens: 104501, stepCount: 3, compactifications: [], contextLimit: 272000, outputLimit: 128000 };
  const rows = [];
  let input = 0;
  let output = 0;
  for (const [i, [fresh, generated]] of [
    [138486, 30325],
    [140086, 28725],
    [138286, 18325],
    [121786, 27126],
  ].entries()) {
    const timestamp = new Date((i + 1) * 1000).toISOString();
    input += fresh;
    output += generated;
    const cached = Math.floor((usage.cacheReadTokens * (i + 1)) / 4);
    rows.push({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input + cached, cached_input_tokens: cached, output_tokens: output } } } });
    if (i === 3) break;
    const boundary = { timestamp, type: 'compacted' };
    rows.push(boundary, boundary, { timestamp: new Date(Date.parse(timestamp) + 1), type: 'event_msg', payload: { type: 'context_compacted' } });
    const diagnostic = `codex_otel.log_only: event.name="codex.api_request" endpoint="/responses/compact" event.timestamp="${timestamp}" conversation.id="${threadId}" auto_compact_token_limit=150000`;
    parseCodexDiagnosticLine(diagnostic, usage);
    parseCodexDiagnosticLine(diagnostic, usage);
  }
  assert.equal(usage.compactifications.length, 3);
  await writeFile(join(codexHome, 'sessions', 'rollout-test-' + threadId + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
  await collectCodexBoundaries(usage, { codexHome, threadId, since: 0 });
  assert.equal(usage.compactifications.length, 3);
  assert.equal(usage.subSessions.length, 4);
  assert.match(usage.subSessionEvidence, /verified/);
  const report = await render({ tool: 'codex', subSessionSize: '150k', _compaction: { limit: 150000 } }, usage);
  assert.match(report, /Auto-compaction at 150k tokens\n\n\(4 sub-sessions\)/);
  assert.match(report, /1\. 138\.5K .*4\. 121\.8K .*538\.6K .*20\.3M cached.*104\.5K output/s);
});

test('a missing cumulative counter cannot verify a zero delta', async t => {
  const codexHome = await mkdtemp(join(tmpdir(), 'rollout-4461-'));
  t.after(() => rm(codexHome, { recursive: true, force: true }));
  const threadId = 'abcdefgh';
  await mkdir(join(codexHome, 'sessions'));
  const count = (timestamp, input) => ({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: null, output_tokens: 0 } } } });
  const rows = [count(new Date(1000), 1), { timestamp: new Date(2000), type: 'compacted' }, count(new Date(3000), 2)];
  await writeFile(join(codexHome, 'sessions', 'rollout-test-' + threadId + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
  const usage = { inputTokens: 2, cacheReadTokens: 0, outputTokens: 0, compactifications: [] };
  await collectCodexBoundaries(usage, { codexHome, threadId, since: 500 });
  assert.match(usage.subSessionEvidence, /Estimated/);
});
