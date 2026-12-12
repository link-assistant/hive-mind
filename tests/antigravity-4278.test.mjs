/** @hive-mind-test-suite default,pr-essential */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { $, command as createCommand } from 'command-stream';

globalThis.use = name => import(name.replace(/@[^/]+$/, ''));
const antigravity = await import('../src/antigravity.lib.mjs');
const { buildAntigravityPlanningInvocation } = await import('../src/antigravity-planning.lib.mjs');
const { attachLogAfterPostSolveRestarts } = await import('../src/attach-logs-guarantee.lib.mjs');
const { attachLogToGitHub } = await import('../src/github.lib.mjs');
const { createInteractiveHandler } = await import('../src/interactive-mode.lib.mjs');
const { recordAiSessionFinished } = await import('../src/log-attach-state.lib.mjs');
const { getModelInfoForComment } = await import('../src/models/index.mjs');
const { buildSessionBudgetStatsData } = await import('../src/solve.results.lib.mjs');

const hydrogen = {
  id: 'gemini-4-hydrogen',
  name: 'Gemini 4 Hydrogen',
  canonical_model_id: 'google/gemini-4-hydrogen',
  limit: { context: 1_048_576, output: 65_536 },
  knowledge: '2026-03',
  cost: { input: 1.5, output: 7.5, cache_read: 0.075 },
};
const planner = { id: 'gemini-planner', name: 'Gemini Planner', cost: { input: 2, output: 8, cache_read: 0.1, reasoning: 12 } };
const model = 'gemini-4-hydrogen-high';
const fixture = new URL('../experiments/issue-4243/fake-agy.mjs', import.meta.url);
const capability = { format: 'duplex', permissionFlag: '--dangerously-skip-permissions', effort: true, settings: true };
const toolEnv = { ...process.env, HIVE_MIND_USE_ROUTER: '0' };

const mockModelsDev = t =>
  t.mock.method(https, 'get', (url, onResponse) => {
    assert.equal(url, 'https://models.dev/api.json');
    process.nextTick(() => {
      const response = new PassThrough();
      response.statusCode = 200;
      onResponse(response);
      response.end(
        JSON.stringify({
          proxy: { name: 'Proxy', models: { [hydrogen.id]: { ...hydrogen, name: 'Proxy alias', cost: { input: 9, output: 9, cache_read: 9 } } } },
          google: { name: 'Google', models: { [hydrogen.id]: hydrogen, [planner.id]: planner } },
        })
      );
    });
    return new EventEmitter();
  });

test('normalizes native effort selectors in worker and planner invocations', () => {
  const { buildAntigravityInvocation } = antigravity;
  const args = (selector, options = {}, supportsEffort = true) =>
    buildAntigravityInvocation({
      capability: { ...capability, effort: supportsEffort },
      argv: { model: selector, ...options },
      prompt: 'OK',
    }).args;
  for (const effort of ['low', 'medium', 'high', 'xhigh']) {
    assert.deepEqual(args(`gemini-4-hydrogen-${effort}`).slice(1, 5), ['--model', hydrogen.id, '--effort', effort]);
  }
  assert.deepEqual(args(`google/${model}`, { think: 'low' }).slice(1, 5), ['--model', hydrogen.id, '--effort', 'low']);
  assert.deepEqual(args(model, {}, false).slice(1, 5), ['--model', model, '--input-format', 'stream-json']);
  assert.deepEqual(args('custom/model-high').slice(1, 5), ['--model', 'custom/model-high', '--input-format', 'stream-json']);
  assert.equal(args('auto').includes('--model'), false);
  assert.deepEqual(buildAntigravityPlanningInvocation({ env: {}, model, userPrompt: 'OK' }).args.slice(-4), ['--model', hydrogen.id, '--effort', 'high']);
});

test('PR comments resolve the official name and context for a legacy reported selector', { timeout: 5000 }, async t => {
  mockModelsDev(t);
  const markdown = await getModelInfoForComment({ tool: 'agy', requestedModel: model, actualModelIds: [model] });
  assert.match(markdown, /Google Antigravity CLI/);
  assert.match(markdown, /\*\*Model: Gemini 4 Hydrogen\*\* \(`google\/gemini-4-hydrogen`\)/);
  assert.match(markdown, /Context window: 1,048,576 tokens/);
  assert.match(markdown, /Knowledge cutoff: 2026-03/);
  assert.doesNotMatch(markdown, /Warning/);
});

test('uses the last cumulative result or priced steps after the last result with usage', { timeout: 5000 }, async () => {
  const { buildAntigravityInvocation, runAntigravitySession } = antigravity;
  const argv = { model };
  const invocation = buildAntigravityInvocation({ capability, argv, prompt: 'OK' });
  for (const scenario of ['pricing', 'partial-usage']) {
    const handler = {
      markAiBusy() {},
      markAiIdle() {},
      attachToolStdin(stream) {
        stream.write(JSON.stringify({ type: 'user', message: { content: 'One more turn.' } }));
      },
      detachToolStdin() {},
    };
    const result = await runAntigravitySession({
      command: process.execPath,
      invocation,
      cwd: process.cwd(),
      env: toolEnv,
      handler,
      argv,
      createCommand: (binary, args, options) => createCommand(binary, [fileURLToPath(fixture), '--fixture', scenario, ...args], options),
    });
    assert.equal(result.success, scenario === 'pricing');
    assert.equal(result.completedTurns, 2);
    const usage = result.resultModelUsage[result.model];
    assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.thinkingTokens, usage.cacheReadTokens], [270, 75, 15, 30]);
  }
});

test('worker and planning estimates flow into logs and the comment budget', { timeout: 10_000, skip: process.platform === 'win32' }, async t => {
  const fetch = mockModelsDev(t);
  const directory = await mkdtemp(join(tmpdir(), 'hive-agy-pricing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cli = join(directory, 'fake-agy.mjs');
  await writeFile(
    cli,
    `#!${process.execPath}
    if (process.argv.includes('--help')) console.log('--dangerously-skip-permissions --settings --effort --input-format --output-format stream-json');
    else {
      process.argv.splice(2, 0, '--fixture', 'pricing');
      await import(${JSON.stringify(fixture.href)});
    }
  `,
    { mode: 0o700 }
  );
  const argv = { tool: 'antigravity', model, planModel: planner.id, playwrightMcp: false, attachLogs: true, tokensBudgetStats: true };
  const logs = [];
  const result = await antigravity.executeAntigravity({
    argv,
    $,
    tempDir: directory,
    antigravityPath: cli,
    issueUrl: 'https://github.com/hive-fixture/example/issues/1',
    log: async message => logs.push(message),
  });
  assert.equal(result.success, true, result.errorInfo?.message);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(result.resultModelUsage[hydrogen.id].costUSD, 0.00032325);
  assert.equal(result.resultModelUsage[planner.id].costUSD, 0.000401);
  assert.equal(result.pricingInfo.tokenUsage.reasoningTokens, 10);
  assert.equal(result.pricingInfo.totalCostUSD, 0.00072425);
  assert.equal(result.publicPricingEstimate, 0.00072425);
  assert.match(logs.join('\n'), /Gemini 4 Hydrogen \(google\/gemini-4-hydrogen\).*context window 1,048,576 tokens.*knowledge cutoff 2026-03/);
  assert.match(logs.join('\n'), /public pricing estimate: \$0\.000724 \(180 input, 50 output including 10 thinking, 20 cache read\)/);

  const { pricingInfo, publicPricingEstimate, resultModelUsage } = result;
  const budgetStatsData = await buildSessionBudgetStatsData({ argv, resultModelUsage, pricingInfo });
  const logFile = join(directory, 'solve.log');
  await writeFile(logFile, 'Antigravity fixture transcript\n'.repeat(10));
  const comments = [];
  const gh = first => async () => {
    if (first?.stdin) comments.push(JSON.parse(first.stdin).body);
    return { code: 0, stdout: first?.stdin ? '{"id":42}' : 'public', stderr: '' };
  };
  for (const outcome of [{}, { errorMessage: 'Fixture failure' }, { isUsageLimit: true }]) {
    const attached = await attachLogToGitHub({
      logFile,
      targetType: 'pr',
      targetNumber: 1,
      owner: 'hive-fixture',
      repo: 'example',
      $: gh,
      log: async () => {},
      recordResources: async () => {},
      requestedModel: model,
      tool: argv.tool,
      argv,
      pricingInfo,
      publicPricingEstimate,
      resultModelUsage,
      budgetStatsData,
      ...outcome,
    });
    assert.equal(attached, true);
  }
  assert.equal(comments.length, 3);
  for (const markdown of comments) {
    assert.match(markdown, /Public pricing estimate: \$0\.000724/);
    assert.match(markdown, /\*\*Main model: Gemini 4 Hydrogen\*\*/);
    assert.match(markdown, /25 output tokens \(including 5 thinking\), \$0\.000323 cost/);
    assert.doesNotMatch(markdown, /\(\d+%\) output tokens/);
  }

  // A new iteration replaces the old budget, including when its known cost is $0.
  const formalPricing = await antigravity.calculateAntigravityPricing('formal-ai', resultModelUsage[hydrogen.id]);
  recordAiSessionFinished({
    publicPricingEstimate: 0,
    pricingInfo: formalPricing,
    resultModelUsage: { 'formal-ai': { ...formalPricing.tokenUsage, costUSD: 0 } },
  });
  assert.equal(
    await attachLogAfterPostSolveRestarts({
      restartIterationsRan: 1,
      shouldAttachLogs: true,
      prNumber: 1,
      owner: 'hive-fixture',
      repo: 'example',
      $: gh,
      log: async () => {},
      getLogFile: () => logFile,
      attachLogToGitHub: options => attachLogToGitHub({ ...options, recordResources: async () => {} }),
      argv: { ...argv, model: 'formal-ai' },
    }),
    true
  );
  assert.match(comments[3], /Public pricing estimate: \$0\.00 \(Free model\)/);
  assert.match(comments[3], /Token usage: 90 input, 25 output, 5 reasoning, 10 cache read/);
  assert.doesNotMatch(comments[3], /\$0\.000724|Gemini Planner/);
});

test('interactive completion shows official metadata and preserves sub-cent estimates', { timeout: 5000 }, async () => {
  const comments = [];
  const handler = createInteractiveHandler({
    owner: 'hive-fixture',
    repo: 'example',
    prNumber: 1,
    log: async () => {},
    execFile: async (_command, _args, options) => {
      comments.push(JSON.parse(options.input).body);
      return { stdout: '{"id":42}' };
    },
  });
  await handler.processEvent({
    type: 'result',
    tool: 'antigravity',
    total_cost_usd: 0.00032325,
    modelUsage: {
      [hydrogen.id]: {
        modelName: hydrogen.name,
        modelId: hydrogen.canonical_model_id,
        contextWindow: hydrogen.limit.context,
        knowledgeCutoff: hydrogen.knowledge,
        inputTokens: 90,
        outputTokens: 25,
        thinkingTokens: 5,
        cacheReadInputTokens: 10,
        costUSD: 0.00032325,
      },
    },
  });
  assert.equal(comments.length, 1);
  assert.match(comments[0], /Public pricing estimate\*\* \| \$0\.000323/);
  assert.match(comments[0], /\*\*Gemini 4 Hydrogen\*\* \(`google\/gemini-4-hydrogen`\)/);
  assert.match(comments[0], /Context window: 1,048,576 tokens/);
  assert.match(comments[0], /Knowledge cutoff: 2026-03/);
  assert.match(comments[0], /\| Thinking \(included in output\) \| 5 \|/);
  assert.match(comments[0], /\| Cost \| \$0\.000323 \|/);
});

test('Formal AI is free and missing public pricing stays unknown', { timeout: 5000 }, async t => {
  const fetch = mockModelsDev(t);
  const usage = { inputTokens: 90, outputTokens: 25, thinkingTokens: 5, cacheReadTokens: 10 };
  const formal = await antigravity.calculateAntigravityPricing('formalai/formal-ai', usage);
  assert.equal(formal.totalCostUSD, 0);
  assert.equal(formal.provider, 'Link.Assistant');
  assert.equal(formal.tokenUsage.inputTokens, 90);
  assert.equal(fetch.mock.callCount(), 0);

  const unknown = await antigravity.calculateAntigravityPricing('custom/model', usage);
  assert.equal(unknown.totalCostUSD, null);
  assert.equal(unknown.tokenUsage.reasoningTokens, 5);
});
