#!/usr/bin/env node
/**
 * @hive-mind-test-suite default,pr-essential
 */

import assert from 'node:assert/strict';
import { stdout } from 'node:process';

import { withTaskMemory } from '../src/lib/prompts/task-memory.mjs';
import { buildCodexGeolocationConfigArgs, withGeolocationPolicy } from '../src/lib/prompts/geolocation-policy.mjs';
import { SOLVE_OPTION_DEFINITIONS } from '../src/lib/cli/solve/config.mjs';
import { getSolvePassthroughOptionNames } from '../src/lib/cli/hive/config.mjs';
import { AGENT_COMMANDER_TOOLS, buildAgentCommanderControllerOptions, buildAgentCommanderToolOptions, executeWithAgentCommander, summarizeAgentCommanderResult, validateAgentCommanderConnection } from '../src/lib/agents/tools/agent-commander.mjs';
import { CLAUDE_MEMORY_DISABLE_ENV, buildCodexMemoryDisableConfigArgs } from '../src/lib/agents/memory-policy.mjs';
import { buildCodexAuxiliaryDisableConfigArgs } from '../src/lib/agents/auxiliary-model-calls-policy.mjs';
import { buildAgentBudgetStats, buildBudgetStatsString } from '../src/lib/agents/claude/runtime/budget-stats.mjs';

const logs = [];
const log = async message => {
  logs.push(String(message));
};

assert.deepEqual([...AGENT_COMMANDER_TOOLS].sort(), ['agent', 'antigravity', 'claude', 'codex', 'gemini', 'opencode', 'qwen']);

const actualAgentCommanderModule = await import('agent-commander');
for (const toolName of AGENT_COMMANDER_TOOLS) {
  assert.equal(actualAgentCommanderModule.isToolSupported({ toolName }), true, `agent-commander should support ${toolName}`);
}

const flagDefinition = SOLVE_OPTION_DEFINITIONS['use-agent-commander'];
assert.equal(flagDefinition.type, 'boolean');
assert.equal(flagDefinition.default, false);
assert.equal(flagDefinition.hidden, true);
assert.ok(getSolvePassthroughOptionNames().includes('use-agent-commander'), 'hive should forward --use-agent-commander to solve workers');

const claudeToolOptions = buildAgentCommanderToolOptions({ verbose: true, fallbackModel: 'opus' }, 'claude');
assert.equal(claudeToolOptions.verbose, true);
assert.equal(claudeToolOptions.fallbackModel, 'opus');
// Issue #2178: agent-commander spawns the CLI itself, so the memory opt-out has
// to travel in its env rather than relying on ~/.claude/settings.json alone. For
// claude these switches are part of the image's quiet configuration, so they are
// not gated on --agent-memory-disabled.
for (const [key, value] of Object.entries(CLAUDE_MEMORY_DISABLE_ENV)) {
  assert.equal(claudeToolOptions.extraEnv[key], value, `agent-commander should export ${key}=${value} to claude`);
  assert.equal(buildAgentCommanderToolOptions({ agentMemoryDisabled: false }, 'claude').extraEnv[key], value, `${key} stays set for claude even with --no-agent-memory-disabled`);
}

// Issue #2178 and #2236: every codex invocation carries both policies, so each
// expectation below is "the reasoning args, then the memory args, then the
// non-essential-model-call args". They are separate flags with separate
// opt-outs, so they are spelled out separately rather than merged into one
// expected list.
const memoryArgs = buildCodexMemoryDisableConfigArgs(true);
assert.deepEqual(memoryArgs, ['-c', 'features.memories=false', '-c', 'features.external_agent_memory_import=false']);
const auxiliaryArgs = buildCodexAuxiliaryDisableConfigArgs(true);
assert.deepEqual(auxiliaryArgs, ['-c', 'features.personality=false']);
const geolocationArgs = buildCodexGeolocationConfigArgs();
const policyArgs = [...memoryArgs, ...auxiliaryArgs];
// Issue #2771: every codex run pins the standard (cheapest) speed tier and the
// short-context window, right after the reasoning args.
// Issue #2406: native goals then stay on in every run, independent of both opt-outs.
const pricingArgs = ['-c', 'service_tier=default', '-c', 'model_context_window=272000', '-c', 'features.goals=true'];

const codexToolOptions = buildAgentCommanderToolOptions({ verbose: true, fallbackModel: 'opus' }, 'codex');
assert.deepEqual(codexToolOptions.extraArgs, ['-c', 'model_reasoning_effort=none', '-c', 'model_reasoning_summary=auto', ...geolocationArgs, ...pricingArgs, ...policyArgs]);

const threshold = { subSessionSize: '150k' };
buildAgentCommanderToolOptions(threshold, 'codex');
assert.equal(threshold._compaction.limit, '150000');

const codexXHighToolOptions = buildAgentCommanderToolOptions({ think: 'xhigh' }, 'codex');
assert.deepEqual(codexXHighToolOptions.extraArgs, ['-c', 'model_reasoning_effort=xhigh', '-c', 'model_reasoning_summary=auto', ...geolocationArgs, ...pricingArgs, ...policyArgs]);

const codexMaxToolOptions = buildAgentCommanderToolOptions({ think: 'max' }, 'codex');
assert.deepEqual(codexMaxToolOptions.extraArgs, ['-c', 'model_reasoning_effort=max', '-c', 'model_reasoning_summary=auto', ...geolocationArgs, ...pricingArgs, ...policyArgs]);

const codexUltraToolOptions = buildAgentCommanderToolOptions({ think: 'ultra' }, 'codex');
assert.deepEqual(codexUltraToolOptions.extraArgs, ['-c', 'model_reasoning_effort=ultra', '-c', 'model_reasoning_summary=auto', '-c', 'rollout_token_budget=500000', ...geolocationArgs, ...pricingArgs, ...policyArgs], 'ultra reasoning effort must be paired with a rollout token budget cap');

const codexUltraCustomBudgetToolOptions = buildAgentCommanderToolOptions({ think: 'ultra', rolloutTokenBudget: 250000 }, 'codex');
assert.deepEqual(codexUltraCustomBudgetToolOptions.extraArgs, ['-c', 'model_reasoning_effort=ultra', '-c', 'model_reasoning_summary=auto', '-c', 'rollout_token_budget=250000', ...geolocationArgs, ...pricingArgs, ...policyArgs]);

const codexMemoryOptOut = buildAgentCommanderToolOptions({ agentMemoryDisabled: false }, 'codex');
assert.deepEqual(codexMemoryOptOut.extraArgs, ['-c', 'model_reasoning_effort=none', '-c', 'model_reasoning_summary=auto', ...geolocationArgs, ...pricingArgs, ...auxiliaryArgs], '--no-agent-memory-disabled should leave the codex command line alone apart from the unrelated #2236 policy');

// Issue #2236: the two opt-outs are independent — turning one off must not turn
// the other off, and turning both off must leave the command line as it was.
const codexAuxiliaryOptOut = buildAgentCommanderToolOptions({ auxiliaryModelCallsDisabled: false }, 'codex');
assert.deepEqual(codexAuxiliaryOptOut.extraArgs, ['-c', 'model_reasoning_effort=none', '-c', 'model_reasoning_summary=auto', ...geolocationArgs, ...pricingArgs, ...memoryArgs], '--no-auxiliary-model-calls-disabled should leave the #2178 memory args alone');

const codexBothOptOut = buildAgentCommanderToolOptions({ agentMemoryDisabled: false, auxiliaryModelCallsDisabled: false }, 'codex');
assert.deepEqual(codexBothOptOut.extraArgs, ['-c', 'model_reasoning_effort=none', '-c', 'model_reasoning_summary=auto', ...geolocationArgs, ...pricingArgs], 'opting out of both policies must add no policy arguments, only the #2771 pricing tier and the #2406 goals');

const geminiToolOptions = buildAgentCommanderToolOptions({ verbose: true }, 'gemini');
assert.deepEqual(geminiToolOptions, { debug: true, extraEnv: { TZ: 'UTC' } });

const claudeOptions = buildAgentCommanderControllerOptions({
  tool: 'claude',
  tempDir: '/tmp/repo',
  prompt: 'user prompt',
  systemPrompt: 'system prompt',
  argv: {
    model: 'sonnet',
    resume: 'session-123',
    verbose: true,
    fallbackModel: 'opus',
  },
});

assert.equal(claudeOptions.tool, 'claude');
assert.equal(claudeOptions.workingDirectory, '/tmp/repo');
assert.equal(claudeOptions.model, 'sonnet', 'Claude rolling aliases must reach Claude Code without being pinned');
assert.equal(claudeOptions.resume, 'session-123');
assert.equal(claudeOptions.json, true);
assert.equal(claudeOptions.toolOptions.verbose, true);
assert.equal(claudeOptions.toolOptions.fallbackModel, 'opus');

const agentOptions = buildAgentCommanderControllerOptions({
  tool: 'agent',
  tempDir: '/tmp/repo',
  prompt: 'user prompt',
  systemPrompt: 'system prompt',
  argv: { model: 'opus' },
});
assert.equal(agentOptions.json, false, 'native agent output is already parsed by agent-commander');

const geminiOptions = buildAgentCommanderControllerOptions({
  tool: 'gemini',
  tempDir: '/tmp/repo',
  prompt: 'user prompt',
  systemPrompt: 'system prompt',
  argv: { model: 'gemini' },
});
assert.equal(geminiOptions.json, true, 'Gemini stream-json output should be parsed by agent-commander');
assert.equal(geminiOptions.model, 'flash', 'Gemini alias should be normalized to the Gemini CLI rolling alias before passing to agent-commander');

const qwenOptions = buildAgentCommanderControllerOptions({
  tool: 'qwen',
  tempDir: '/tmp/repo',
  prompt: 'user prompt',
  systemPrompt: 'system prompt',
  argv: { model: 'qwen' },
});
assert.equal(qwenOptions.json, true, 'Qwen stream-json output should be parsed by agent-commander');
assert.equal(qwenOptions.model, 'qwen3-coder-plus', 'Qwen alias should be normalized before passing to agent-commander');

const validationCapture = {};
const validationModule = {
  isToolSupported: ({ toolName }) => toolName === 'opencode',
  agent: options => {
    validationCapture.options = options;
    return {
      start: async options => {
        validationCapture.start = options;
      },
    };
  },
};

assert.equal(
  await validateAgentCommanderConnection({
    tool: 'opencode',
    model: 'grok-code',
    log,
    agentCommanderModule: validationModule,
  }),
  true
);
assert.equal(validationCapture.options.tool, 'opencode');
assert.equal(validationCapture.options.model, 'opencode/grok-code');
assert.deepEqual(validationCapture.start, { dryRun: true, attached: false });

const executionCapture = {};
const executionModule = {
  isToolSupported: ({ toolName }) => AGENT_COMMANDER_TOOLS.has(toolName),
  agent: options => {
    executionCapture.options = options;
    return {
      start: async options => {
        executionCapture.start = options;
      },
      stop: async () => ({
        exitCode: 0,
        sessionId: 'codex-session-1',
        output: {
          plain: '{"type":"result","summary":"done from codex"}\n',
          parsed: [{ type: 'result', summary: 'done from codex', session_id: 'codex-session-1' }],
        },
        usage: {
          inputTokens: 11,
          outputTokens: 7,
        },
        metadata: {
          success: true,
          sessionId: 'codex-session-from-metadata',
          limitReached: false,
          limitResetTime: null,
          limitTimezone: null,
          anthropicTotalCostUSD: null,
          publicPricingEstimate: null,
          pricingInfo: null,
          resultSummary: 'done from metadata',
          resultModelUsage: { modelId: 'gpt-5.5' },
          streamTokenUsage: {
            inputTokens: 11,
            outputTokens: 7,
          },
          subAgentCalls: null,
          errorDuringExecution: false,
        },
      }),
    };
  },
};

const promptModule = {
  buildUserPrompt: params => `issue ${params.issueNumber} in ${params.workspaceTmpDir}`,
  buildSystemPrompt: params => `system for ${params.argv.tool}`,
};

const result = await executeWithAgentCommander({
  agentCommanderModule: executionModule,
  promptModule,
  issueUrl: 'https://github.com/link-assistant/hive-mind/issues/1043',
  issueNumber: 1043,
  prNumber: 1044,
  prUrl: 'https://github.com/link-assistant/hive-mind/pull/1044',
  branchName: 'issue-1043-824a8917a5fe',
  tempDir: '/tmp/repo',
  workspaceTmpDir: '/tmp/repo/tmp',
  isContinueMode: false,
  mergeStateStatus: null,
  forkedRepo: null,
  feedbackLines: [],
  forkActionsUrl: null,
  owner: 'link-assistant',
  repo: 'hive-mind',
  argv: {
    tool: 'codex',
    model: 'gpt-5.5',
    resume: 'codex-session-1',
    verbose: false,
  },
  log,
});

assert.equal(executionCapture.options.tool, 'codex');
assert.equal(executionCapture.options.workingDirectory, '/tmp/repo');
assert.equal(executionCapture.options.prompt, 'issue 1043 in /tmp/repo/tmp');
// Available memory can change between launch and assertion. Keep the full
// managed instruction and privacy policy under test except that one sample.
const stablePrompt = text => text.replace(/Current headroom (?:[0-9]+\.[0-9]{2} GiB|unknown)\./, 'Current headroom <sample>.');
assert.equal(stablePrompt(executionCapture.options.systemPrompt), stablePrompt(withTaskMemory(withGeolocationPolicy('system for codex'))));
assert.equal(executionCapture.options.model, 'gpt-5.5');
assert.equal(executionCapture.options.resume, 'codex-session-1');
assert.equal(executionCapture.options.json, true);
assert.equal(executionCapture.start.dryRun, false);
assert.equal(executionCapture.start.attached, false);
assert.equal(typeof executionCapture.start.onOutput, 'function');
assert.equal(result.success, true);
assert.equal(result.sessionId, 'codex-session-from-metadata');
assert.equal(result.resultSummary, 'done from metadata');
assert.deepEqual(result.resultModelUsage, { modelId: 'gpt-5.5' });
assert.deepEqual(result.streamTokenUsage, { inputTokens: 11, outputTokens: 7 });

const claudeSummary = summarizeAgentCommanderResult({
  tool: 'claude',
  result: {
    exitCode: 0,
    output: {
      plain: '',
      parsed: [{ type: 'result', result: 'done from claude', session_id: 'claude-session-1', total_cost_usd: 0.12 }],
    },
  },
});
assert.equal(claudeSummary.sessionId, 'claude-session-1');
assert.equal(claudeSummary.anthropicTotalCostUSD, 0.12);
assert.equal(claudeSummary.resultSummary, 'done from claude');

for (const tool of ['agent', 'opencode']) {
  const summarize = (totalCost, parts) =>
    summarizeAgentCommanderResult({
      tool,
      result: {
        metadata: { pricingInfo: { totalCostUSD: totalCost, source: `${tool}-stream-usage` }, publicPricingEstimate: totalCost, streamTokenUsage: { inputTokens: 10, totalCost } },
        output: { parsed: parts.map(part => ({ type: 'step_finish', part })) },
      },
    });
  const priced = summarize(0.1, [{ cost: 0.1 }]);
  assert.equal(priced.publicPricingEstimate, null);
  assert.equal(priced.pricingInfo.totalCostUSD, null);
  assert.equal(priced.pricingInfo.providerTotalCostUSD, 0.1);
  assert.equal(summarize(0, [{ cost: 0 }]).pricingInfo.providerTotalCostUSD, 0);
  assert.equal(summarize(0.1, [{ cost: 0.1 }, {}]).pricingInfo.providerTotalCostUSD, undefined);
  assert.equal(summarize(0, []).pricingInfo.providerTotalCostUSD, undefined);
}
const codexCost = summarizeAgentCommanderResult({ tool: 'codex', result: { metadata: { anthropicTotalCostUSD: 1.25, publicPricingEstimate: 1.24 } } });
assert.equal(codexCost.anthropicTotalCostUSD, null);
assert.equal(codexCost.pricingInfo.providerTotalCostUSD, 1.25);
assert.equal(codexCost.publicPricingEstimate, 1.24);

const agentUsageSummary = summarizeAgentCommanderResult({
  tool: 'agent',
  result: {
    exitCode: 0,
    output: {
      plain: 'done',
      parsed: [{ type: 'result', result: 'done' }],
    },
    usage: {
      inputTokens: 94,
      outputTokens: 6600,
      cacheReadTokens: 1_100_000,
      cacheWriteTokens: 61_200,
      totalCost: 0.219954,
      contextLimit: 200_000,
      outputLimit: 64_000,
      respondedModelId: 'opencode/claude-haiku-4-5',
    },
  },
});
assert.equal(agentUsageSummary.publicPricingEstimate, null);
assert.equal(agentUsageSummary.pricingInfo.providerTotalCostUSD, 0.219954);
assert.equal(agentUsageSummary.pricingInfo.tokenUsage.contextFillInputTokens, 61_294);
const agentBudgetStats = buildAgentBudgetStats(agentUsageSummary.pricingInfo.tokenUsage, agentUsageSummary.pricingInfo);
const agentBudgetComment = buildBudgetStatsString(agentBudgetStats);
assert.ok(agentBudgetComment.includes('- 61.3K / 200K (31%) input tokens, 6.6K / 64K (10%) output tokens'), agentBudgetComment);
assert.ok(agentBudgetComment.includes('Total: (94 new + 61.2K cache writes + 1.1M cache reads) input tokens'), agentBudgetComment);

stdout.write('agent-commander option tests passed\n');
