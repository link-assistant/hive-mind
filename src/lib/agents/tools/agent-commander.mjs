#!/usr/bin/env node
import { fillQuotaReset } from './antigravity-quota.mjs';
import { antigravityModelId, buildAntigravityModelArgs, isAntigravityTool, resolveAntigravityEffort } from '../antigravity/runtime.mjs';
import { applyAntigravityPricing, createAntigravityUsageTracker } from '../antigravity/pricing.mjs';
import { createCredentialStreamSanitizer, sanitizeTerminalText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { observeWorker, withWorkerCheckpoint } from '../../cli/tasks/worker-checkpoint.mjs';
import { isRetryProgressEvent } from './runtime/retry-progress.mjs';
import { nativeCodexFlags, reasoningFlags, tierFlags } from '../codex/cli-flags.mjs';
import { withTaskMemory } from '../../prompts/task-memory.mjs';
import { commandOutput } from '../../runtime/errors/transient-errors.mjs';
import { buildGeolocationEnv, buildCodexGeolocationConfigArgs, withGeolocationPolicy } from '../../prompts/geolocation-policy.mjs';
import { formatCost } from '../../github/cost-info.mjs';
import { promptText } from '../../prompts/prompt-text.mjs';
/**
 * Experimental agent-commander execution adapter.
 *
 * This module is only used when solve is called with --use-agent-commander.
 * Default tool execution remains in lib/agents/tools/claude.mjs, lib/agents/tools/codex.mjs,
 * lib/agents/tools/opencode.mjs, and lib/agents/tools/agent.mjs.
 */

import { resolveCodexReasoningEffort } from '../codex/runtime/options.mjs';
import { recordThinking, claudeThinkingLabel } from '../effective-thinking.mjs';
import { resolveRuntimeCodexReasoningEffort } from '../codex/runtime/reasoning.mjs';
import { getClaudeEnv, getThinkingLevelToTokens } from '../../config/config.mjs';
import { mapModelToId as mapClaudeModelToId } from '../claude/runtime/model-utils.mjs';
import { buildClaudePromptCacheEnv } from '../claude/prompt-cache.mjs';
import { mapClaudeSubAgentModelToEnvValue, mapModelForTool } from '../../../models/index.mjs';
import { parseSubSessionSize } from '../../cli/tasks/sub-session-size.mjs';
import { applyClaudePricingTierToEnv, buildCodexPricingTierConfigArgs, resolveClaudeModelForContext, resolvePricingTier } from '../../models/pricing-tier.mjs'; // Issue #2771
import { detectUsageLimit } from '../../limits/usage-limit.mjs';
import { isRecoverableAgentToolError } from '../error-events.mjs';
import { applyServedModelPricing } from '../../formal-ai/pricing.mjs'; // Issue #2119, #3279
import { getCacheReadTokenCount, getCumulativeContextInputTokens, getOutputTokenCount } from '../../prompts/context-fill.mjs';
import { stageAgentChanges, ensureAiToolScratchIgnored, filterAiToolScratchFromStatus } from '../ai-tool-scratch.mjs';
import { CLAUDE_MEMORY_DISABLE_ENV, buildCodexMemoryDisableConfigArgs, isAgentMemoryDisabled } from '../memory-policy.mjs'; // Issue #2178
import { buildCodexAuxiliaryDisableConfigArgs, buildCodexEssentialFeatureConfigArgs, isAuxiliaryModelCallsDisabled } from '../auxiliary-model-calls-policy.mjs'; // Issue #2236, #2406
import { logFinalPrompts } from '../../logging/prompt-log.mjs';
import { createPreparedToolResult, isPrepareOnly } from '../../formal-ai/index.mjs';

export const AGENT_COMMANDER_TOOLS = new Set(['claude', 'codex', 'opencode', 'agent', 'qwen', 'gemini', 'antigravity']);

const TOOL_EXECUTABLE_CONFIG = {
  antigravity: { argvKey: 'antigravityPath', envKey: 'ANTIGRAVITY_PATH' },
  claude: { argvKey: 'claudePath', envKey: 'CLAUDE_PATH' },
  codex: { argvKey: 'codexPath', envKey: 'CODEX_PATH' },
  opencode: { argvKey: 'opencodePath', envKey: 'OPENCODE_PATH' },
  agent: { argvKey: 'agentPath', envKey: 'AGENT_PATH' },
  qwen: { argvKey: 'qwenPath', envKey: 'QWEN_PATH' },
  gemini: { argvKey: 'geminiPath', envKey: 'GEMINI_PATH' },
};

const getConfiguredExecutable = (argv = {}, tool) => {
  const config = TOOL_EXECUTABLE_CONFIG[tool];
  if (!config) return null;
  return argv[config.argvKey] || process.env[config.envKey] || null;
};

const appendExtraArgs = (options, args) => {
  if (!Array.isArray(args) || args.length === 0) return;
  options.extraArgs = [...(options.extraArgs || []), ...args];
};

const appendExtraEnv = (options, env) => {
  const entries = Object.entries(env || {}).filter(([, value]) => value !== undefined && value !== null && value !== false);
  if (entries.length === 0) return;
  options.extraEnv = {
    ...(options.extraEnv || {}),
    ...Object.fromEntries(entries.map(([key, value]) => [key, String(value)])),
  };
};

// Issue #2771: the cheapest pricing tier (standard speed, short context) for this run.
const resolveAgentCommanderPricingTier = (tool, argv = {}) =>
  resolvePricingTier({
    tool,
    model: argv.model,
    modelId: argv.model ? (tool === 'claude' ? mapClaudeModelToId(argv.model) : mapModelForTool(tool, argv.model)) : undefined,
    disable1mContext: argv.disable1mContext,
    subSessionSize: argv.subSessionSize,
    speed: argv.speed,
  });

const buildClaudeToolOptions = (argv = {}) => {
  const options = {};
  options.verbose = !!argv.verbose;
  if (argv.fallbackModel) options.fallbackModel = argv.fallbackModel;

  const extraEnv = buildClaudePromptCacheEnv();
  const thinkingBudget = argv.thinkingBudget ?? getThinkingLevelToTokens(argv.maxThinkingBudget)[argv.think];
  const thinkingEnv = getClaudeEnv({ model: argv.model || 'opus', thinkLevel: argv.think, thinkingBudget, maxBudget: argv.maxThinkingBudget });
  recordThinking(argv, claudeThinkingLabel(argv.model || 'opus', thinkingEnv, argv.maxThinkingBudget));
  if (thinkingEnv.MAX_THINKING_TOKENS !== undefined) extraEnv.MAX_THINKING_TOKENS = thinkingEnv.MAX_THINKING_TOKENS;
  if (thinkingEnv.CLAUDE_CODE_EFFORT_LEVEL) extraEnv.CLAUDE_CODE_EFFORT_LEVEL = thinkingEnv.CLAUDE_CODE_EFFORT_LEVEL;
  applyClaudePricingTierToEnv(extraEnv, resolveAgentCommanderPricingTier('claude', argv)); // Issue #2771
  if (argv.showThinkingContent) extraEnv.CLAUDE_CODE_SHOW_THINKING = '1';
  if (argv.planModel) extraEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = argv.planModel;
  if (argv.subAgentModel) extraEnv.CLAUDE_CODE_SUBAGENT_MODEL = mapClaudeSubAgentModelToEnvValue(argv.subAgentModel);
  // Issue #2178: agent-commander spawns `claude` itself, so it needs the memory
  // opt-out in its own env rather than relying on the settings file alone. Not
  // gated on --agent-memory-disabled: for claude these switches are part of the
  // quiet configuration baked into the image, and the flag governs the tools
  // whose memory is applied per run (codex, gemini, qwen).
  Object.assign(extraEnv, CLAUDE_MEMORY_DISABLE_ENV);
  appendExtraEnv(options, extraEnv);

  return options;
};

const buildCodexToolOptions = (argv = {}) => {
  const options = {};
  const { reasoningEffort, rolloutTokenBudget } = argv.codexReasoningSettings ?? resolveCodexReasoningEffort(argv);
  recordThinking(argv, reasoningEffort);
  const reasoningArgs = reasoningFlags(argv.nativeFlags, reasoningEffort);
  // Issue #2027: pair GPT-5.6 Sol's multi-agent `ultra` effort with a rollout token budget cap.
  if (rolloutTokenBudget) {
    reasoningArgs.push('-c', `rollout_token_budget=${rolloutTokenBudget}`);
  }
  appendExtraArgs(options, [...reasoningArgs, ...buildCodexGeolocationConfigArgs(argv)]);

  // Issue #2771: standard service tier and the 272K short-context window by default.
  const tier = resolveAgentCommanderPricingTier('codex', argv);
  let parsedSubSessionSize = { kind: 'default', tokens: null, percent: null, raw: '' };
  try {
    parsedSubSessionSize = parseSubSessionSize(argv.subSessionSize);
  } catch {
    // The embedded Codex path logs parse warnings later. Keep agent-commander
    // command construction permissive so validation can still run.
  }
  const { serviceTierArgs, contextWindowArgs, subSessionSizeArgs, capped } = buildCodexPricingTierConfigArgs({ tier, parsedSubSessionSize });
  argv._compaction = { window: tier.longContext ? null : tier.shortContextTokens, limit: subSessionSizeArgs.at(-1)?.split('=')[1], capped };
  appendExtraArgs(options, [...tierFlags(argv.nativeFlags, serviceTierArgs), ...contextWindowArgs]);
  appendExtraArgs(options, buildCodexEssentialFeatureConfigArgs()); // Issue #2406: native goals stay on
  appendExtraArgs(options, buildCodexMemoryDisableConfigArgs(isAgentMemoryDisabled(argv))); // Issue #2178
  appendExtraArgs(options, buildCodexAuxiliaryDisableConfigArgs(isAuxiliaryModelCallsDisabled(argv))); // Issue #2236
  appendExtraArgs(options, subSessionSizeArgs);

  return options;
};

const defaultLog = async (message, options = {}) => {
  if (options.verbose && !global.verboseMode) return;
  if (options.level === 'error') {
    console.error(message);
  } else if (options.level === 'warning' || options.level === 'warn') {
    console.warn(message);
  } else {
    console.log(message);
  }
};

const getAgentCommander = async () => {
  try {
    return await import('agent-commander');
  } catch (error) {
    throw new Error(`agent-commander is not installed or cannot be loaded. Install it with: npm install agent-commander\nOriginal error: ${error.message}`, { cause: error });
  }
};

export const isAgentCommanderAvailable = async () => {
  try {
    await getAgentCommander();
    return true;
  } catch {
    return false;
  }
};

export const getAgentCommanderToolName = (argv = {}) => (isAntigravityTool(argv.tool) ? 'antigravity' : argv.tool || 'claude');

const resolveAgentCommanderModel = (tool, model, argv = { model }) => {
  if (!model) return model;
  if (isAntigravityTool(tool)) return antigravityModelId(model);
  if (tool === 'claude') {
    // Issue #2771: plain model names by default; `[1m]` only for long-context runs.
    const { longContext } = resolveAgentCommanderPricingTier('claude', { ...argv, model });
    const contextModel = resolveClaudeModelForContext(model, { longContext, mapModelToId: mapClaudeModelToId }).model;
    return mapClaudeModelToId(contextModel, { preserveRollingAlias: true });
  }
  return mapModelForTool(tool, model);
};

export const buildAgentCommanderToolOptions = (argv = {}, tool = getAgentCommanderToolName(argv)) => {
  if (argv.think === 'auto' && !['claude', 'codex'].includes(tool)) throw new Error(`--think auto is not supported by ${tool}`);
  const options = tool === 'claude' ? buildClaudeToolOptions(argv) : tool === 'codex' ? buildCodexToolOptions(argv) : {};

  if (isAntigravityTool(tool)) {
    const { level } = buildAntigravityModelArgs(argv.model, resolveAntigravityEffort(argv));
    if (level) options.reasoningEffort = level;
    recordThinking(argv, level ?? null);
  }
  appendExtraEnv(options, buildGeolocationEnv(argv));
  const executable = getConfiguredExecutable(argv, tool);
  if (executable) {
    options.executable = executable;
  }

  if (tool === 'gemini' && argv.verbose) options.debug = true;

  return options;
};

export const buildAgentCommanderControllerOptions = ({ tool, tempDir, prompt, systemPrompt, argv = {} }) => ({
  tool,
  workingDirectory: tempDir,
  prompt,
  systemPrompt: withTaskMemory(withGeolocationPolicy(systemPrompt, argv)),
  model: resolveAgentCommanderModel(tool, argv.model, argv),
  json: tool !== 'agent',
  resume: argv.resume,
  toolOptions: buildAgentCommanderToolOptions(argv, tool),
});

export const validateAgentCommanderConnection = async ({ tool, model, log = defaultLog, agentCommanderModule = null }) => {
  try {
    const module = agentCommanderModule || (await getAgentCommander());
    const { agent, isToolSupported } = module;
    const toolName = getAgentCommanderToolName({ tool });

    if (!AGENT_COMMANDER_TOOLS.has(toolName) || !isToolSupported({ toolName })) {
      await log(`[agent-commander] Tool '${toolName}' is not supported`, { level: 'error' });
      return false;
    }

    const controller = agent({
      tool: toolName,
      workingDirectory: process.cwd(),
      prompt: promptText('prompt.templates.agent-commander.validateAgentCommanderConnection.text1'),
      model: resolveAgentCommanderModel(toolName, model),
      json: toolName !== 'agent',
      toolOptions: buildAgentCommanderToolOptions({ model }, toolName),
    });
    await controller.start({ dryRun: true, attached: false });
    await log(`[agent-commander] ${toolName} command construction validated`, { verbose: true });
    return true;
  } catch (error) {
    await log(`[agent-commander] Connection validation failed: ${error.message}`, { level: 'error' });
    return false;
  }
};

const getPromptModule = async tool => {
  if (tool === 'claude') return await import('../../prompts/claude.mjs');
  if (tool === 'codex' || isAntigravityTool(tool)) return await import('../../prompts/codex.mjs');
  if (tool === 'opencode') return await import('../../prompts/opencode.mjs');
  if (tool === 'agent') return await import('../../prompts/agent.mjs');
  if (tool === 'qwen') return await import('../../prompts/qwen.mjs');
  if (tool === 'gemini') return await import('../../prompts/gemini.mjs');
  throw new Error(`Unsupported tool for agent-commander: ${tool}`);
};

export const getPlaywrightMcpAvailabilityCheck = async tool => {
  if (tool === 'opencode') return (await import('./opencode.mjs')).checkPlaywrightMcpAvailability;
  if (tool === 'codex') return (await import('./codex.mjs')).checkPlaywrightMcpAvailability;
  if (tool === 'agent') return (await import('./agent.mjs')).checkPlaywrightMcpAvailability;
  if (tool === 'qwen') return (await import('./qwen.mjs')).checkPlaywrightMcpAvailability;
  if (tool === 'gemini') return (await import('./gemini.mjs')).checkPlaywrightMcpAvailability;
  return (await import('./claude.mjs')).checkPlaywrightMcpAvailability;
};

export const resolvePlaywrightMcpForAgentCommander = async ({ argv, log = defaultLog, tool = getAgentCommanderToolName(argv) }) => {
  if (argv.playwrightMcp === false) return;
  if (!argv.promptPlaywrightMcp) {
    await log('ℹ️  Playwright MCP explicitly disabled via --no-prompt-playwright-mcp', { verbose: true });
    return;
  }

  const checkFn = await getPlaywrightMcpAvailabilityCheck(tool);
  const available = await checkFn();
  if (available) {
    await log('🎭 Playwright MCP detected - enabling browser automation hints', { verbose: true });
  } else {
    await log('ℹ️  Playwright MCP not detected - browser automation hints will be disabled', { verbose: true });
    argv.promptPlaywrightMcp = false;
  }
};

const getParsedMessages = result => {
  const parsed = result?.output?.parsed;
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') return [parsed];
  return [];
};

const extractResultSummary = (messages, plainOutput) => {
  for (const message of [...messages].reverse()) {
    if (typeof message?.result === 'string' && message.result.trim()) return message.result.trim();
    if (typeof message?.summary === 'string' && message.summary.trim()) return message.summary.trim();
    if (typeof message?.text === 'string' && message.text.trim()) return message.text.trim();
    if (typeof message?.message === 'string' && message.message.trim()) return message.message.trim();
    if (typeof message?.item?.content === 'string' && message.item.content.trim()) return message.item.content.trim();
    if (Array.isArray(message?.item?.content)) {
      const text = message.item.content
        .map(part => part?.text || '')
        .join('')
        .trim();
      if (text) return text;
    }
  }

  return plainOutput?.trim() ? plainOutput.trim().slice(-4000) : null;
};

// A failed tool call is a tool result the model recovers from, not a run error.
const hasErrorMessage = messages => messages.some(message => !isRecoverableAgentToolError(message) && (message?.is_error === true || message?.type === 'error' || message?.type === 'step_error' || message?.error));

const normalizeAgentCommanderTokenUsage = usage => {
  if (!usage || typeof usage !== 'object') return null;
  const normalized = {
    ...usage,
    contextFillInputTokens: usage.contextFillInputTokens ?? getCumulativeContextInputTokens(usage),
  };
  const cacheReadTokens = getCacheReadTokenCount(normalized);
  const hasTokenCounts = getCumulativeContextInputTokens(normalized) > 0 || getOutputTokenCount(normalized) > 0 || cacheReadTokens > 0;
  if (!hasTokenCounts) return null;
  if (!normalized.stepCount) normalized.stepCount = 1;
  return normalized;
};

const enrichPricingInfoWithTokenUsage = ({ pricingInfo = null, usage = null, tool = null, publicPricingEstimate = null }) => {
  const tokenUsage = normalizeAgentCommanderTokenUsage(pricingInfo?.tokenUsage || usage);
  if (!tokenUsage) return pricingInfo || null;

  return {
    source: 'agent-commander',
    ...(pricingInfo || {}),
    provider: pricingInfo?.provider || tool || 'agent-commander',
    modelId: pricingInfo?.modelId || tokenUsage.respondedModelId || tokenUsage.requestedModelId || null,
    modelName: pricingInfo?.modelName || tokenUsage.respondedModelId || tokenUsage.requestedModelId || null,
    totalCostUSD: pricingInfo?.totalCostUSD ?? publicPricingEstimate ?? null,
    tokenUsage,
  };
};

export const summarizeAgentCommanderResult = ({ result, tool, model = null }) => {
  const plainOutput = result?.output?.plain || '';
  const metadata = result?.metadata && typeof result.metadata === 'object' ? result.metadata : null;
  const messages = getParsedMessages(result);
  const resultMessage = messages.findLast(message => message?.type === 'result');
  const streamTokenUsage = metadata?.streamTokenUsage || result?.usage || null;
  const total = metadata?.anthropicTotalCostUSD ?? resultMessage?.total_cost_usd;
  // Agent Commander labels its sum of Agent/OpenCode step costs as a public
  // estimate. It is the same stream, so it cannot independently confirm itself.
  const agentStream = tool === 'agent' || tool === 'opencode';
  const fromStream = agentStream && metadata?.pricingInfo?.source === `${tool}-stream-usage`;
  const steps = agentStream ? messages.filter(message => message?.type === 'step_finish') : [];
  const streamCost = streamTokenUsage?.totalCost ?? streamTokenUsage?.totalCostUSD;
  const complete = steps.length ? steps.every(step => Number.isFinite(step.part?.cost)) : streamCost > 0;
  const reported = metadata?.providerTotalCostUSD ?? metadata?.pricingInfo?.providerTotalCostUSD ?? (tool !== 'claude' ? total : null) ?? (agentStream && complete ? streamCost : null);
  const estimate = fromStream ? null : (metadata?.publicPricingEstimate ?? metadata?.pricingInfo?.totalCostUSD ?? null);
  const pricing = fromStream ? { ...metadata.pricingInfo, totalCostUSD: null } : metadata?.pricingInfo;
  const enrichedPricingInfo = enrichPricingInfoWithTokenUsage({
    pricingInfo: Number.isFinite(reported) ? { ...pricing, providerTotalCostUSD: reported } : pricing,
    usage: streamTokenUsage,
    tool,
    publicPricingEstimate: estimate,
  });
  const { pricingInfo, publicPricingEstimate, anthropicTotalCostUSD } = applyServedModelPricing({
    tool,
    model,
    pricingInfo: enrichedPricingInfo,
    publicPricingEstimate: estimate,
    anthropicTotalCostUSD: tool === 'claude' && Number.isFinite(total) ? total : null,
    tokenUsage: streamTokenUsage,
  });
  if (metadata) {
    return {
      success: metadata.success === true,
      sessionId: metadata.sessionId || result.sessionId || null,
      limitReached: !!metadata.limitReached,
      limitResetTime: metadata.limitResetTime || null,
      limitTimezone: metadata.limitTimezone || null,
      anthropicTotalCostUSD,
      publicPricingEstimate,
      pricingInfo,
      resultSummary: metadata.resultSummary || null,
      resultModelUsage: metadata.resultModelUsage || null,
      streamTokenUsage,
      subAgentCalls: metadata.subAgentCalls || null,
      errorDuringExecution: metadata.errorDuringExecution === true || result?.exitCode !== 0,
      result: plainOutput,
    };
  }

  const usageLimit = detectUsageLimit(plainOutput);
  return {
    success: result?.exitCode === 0 && !usageLimit.isUsageLimit && !hasErrorMessage(messages),
    sessionId: result?.sessionId || resultMessage?.session_id || null,
    limitReached: usageLimit.isUsageLimit,
    limitResetTime: usageLimit.resetTime,
    limitTimezone: usageLimit.timezone,
    anthropicTotalCostUSD,
    publicPricingEstimate,
    pricingInfo,
    resultSummary: extractResultSummary(messages, plainOutput),
    resultModelUsage: null,
    streamTokenUsage,
    subAgentCalls: null,
    errorDuringExecution: result?.exitCode !== 0 || hasErrorMessage(messages),
    result: plainOutput,
  };
};

export const executeWithAgentCommander = async params => {
  const { agentCommanderModule = null, promptModule = null, log = defaultLog, argv, tempDir, workspaceTmpDir, ...promptParams } = params;
  const tool = getAgentCommanderToolName(argv);
  const module = agentCommanderModule || (await getAgentCommander());

  if (!AGENT_COMMANDER_TOOLS.has(tool) || !module.isToolSupported({ toolName: tool })) {
    throw new Error(`agent-commander does not support tool '${tool}'`);
  }

  const prompts = promptModule || (await getPromptModule(tool));
  const promptBuilderParams = { ...promptParams, tempDir, workspaceTmpDir, argv, ...(isAntigravityTool(tool) && { promptTool: tool }) };
  const prompt = prompts.buildUserPrompt(promptBuilderParams);
  const systemPrompt = prompts.buildSystemPrompt(promptBuilderParams);
  const resolvedArgv = tool === 'codex' ? { ...argv, nativeFlags: await nativeCodexFlags(getConfiguredExecutable(argv, tool) ?? 'codex', process.env, log), codexReasoningSettings: await resolveRuntimeCodexReasoningEffort(argv, { log }) } : argv;
  const controllerOptions = buildAgentCommanderControllerOptions({ tool, tempDir, prompt, systemPrompt, argv: resolvedArgv });

  if (resolvedArgv._compaction) argv._compaction = resolvedArgv._compaction;
  if (argv.verbose) {
    await log('\n[agent-commander] Final prompt structure:', { verbose: true });
    await log(`   Tool: ${tool}`, { verbose: true });
    await log(`   User prompt characters: ${prompt.length}`, { verbose: true });
    await log(`   System prompt characters: ${systemPrompt.length}`, { verbose: true });
  }
  // PR #4083 feedback: the exact prompts agent-commander hands to the tool, always in full.
  await logFinalPrompts({
    log,
    tool: `${tool} (agent-commander)`,
    prompts: [
      { kind: 'user', text: controllerOptions.prompt, delivery: 'agent-commander', keepEmpty: true },
      { kind: 'system', text: controllerOptions.systemPrompt, delivery: 'agent-commander' },
    ],
  });

  const controller = module.agent(controllerOptions);
  const dryRun = isPrepareOnly(argv);
  await log(`\n[agent-commander] Starting ${tool} execution${dryRun ? ' (dry-run)' : ''}...`);
  const run = async () => {
    const { signal } = params;
    signal?.throwIfAborted();
    const output = { stdout: createCredentialStreamSanitizer({ terminal: true }), stderr: createCredentialStreamSanitizer({ terminal: true }) };
    let result;
    try {
      await controller.start({
        dryRun,
        onMessage: data => observeWorker(data, isRetryProgressEvent(tool, data)),
        attached: false,
        onOutput: chunk => {
          const key = chunk.type === 'stderr' ? 'stderr' : 'stdout';
          const safe = output[key].write(chunk.data);
          if (safe) process[key].write(safe);
        },
      });
      if (dryRun) {
        await log('🧪 Command prepared; AI execution skipped.');
        return createPreparedToolResult();
      }
      let cancellation;
      const cancel = () => {
        cancellation = Promise.resolve()
          .then(() => controller.cancel())
          .catch(() => null);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        if (signal?.aborted) cancel();
        else result = await controller.stop();
      } finally {
        signal?.removeEventListener('abort', cancel);
        await cancellation;
      }
      signal?.throwIfAborted();
    } finally {
      for (const [key, stream] of Object.entries(output)) {
        const tail = stream.flush();
        if (tail) process[key].write(tail);
      }
    }
    await log(`[agent-commander] ${tool} exited with code ${result.exitCode}`);
    const summary = summarizeAgentCommanderResult({ result, tool, model: argv.model });
    if (isAntigravityTool(tool)) {
      const usage = createAntigravityUsageTracker();
      let last;
      let tools = 0;
      for (const event of getParsedMessages(result)) {
        if (event?.step_update) {
          usage.step(event.step_update);
          if (event.step_update.step_type === 'tool' && ['DONE', 'ERROR'].includes(event.step_update.state)) tools++;
        }
        const turn = event?.event === 'result' ? event.result : event?.status ? event : null;
        if (turn) {
          last = turn;
          usage.result(turn);
        }
      }
      const failure = last?.status === 'ERROR' && typeof last.error === 'string' ? sanitizeTerminalText(last.error) : null;
      if (failure) {
        summary.errorInfo = { message: failure, exitCode: result.exitCode };
        const quota = detectUsageLimit(failure);
        if (quota.isUsageLimit) Object.assign(summary, { limitReached: true, limitResetTime: quota.resetTime, limitTimezone: quota.timezone });
      }
      await fillQuotaReset(summary, process.env, argv, getConfiguredExecutable(argv, tool) || process.env.ANTIGRAVITY_PATH || 'agy');
      summary.success = last?.status === 'SUCCESS' && result.exitCode === 0 && !summary.limitReached && !summary.errorDuringExecution;
      summary.errorDuringExecution = !summary.success;
      summary.sessionId = last?.conversation_id ?? summary.sessionId;
      summary.resultSummary = typeof last?.response === 'string' ? sanitizeTerminalText(last.response) : null;
      summary.result = sanitizeTerminalText(summary.result);
      summary.toolUseCount = tools;
      const model = last?.model || controllerOptions.model || 'auto';
      const totals = usage.totals();
      if (totals) {
        summary.streamTokenUsage = totals;
        summary.resultModelUsage = { [model]: totals };
        await applyAntigravityPricing(summary, { model, log });
      }
    }
    const cost = formatCost(summary.publicPricingEstimate, summary.anthropicTotalCostUSD, summary.pricingInfo);
    if (cost) await log(cost);
    return summary;
  };
  return dryRun ? run() : withWorkerCheckpoint(params, run);
};

export const checkForUncommittedChanges = async (tempDir, owner, repo, branchName, $, log = defaultLog, autoCommit = false, autoRestartEnabled = true) => {
  await log('\n🔍 Checking for uncommitted changes...');
  // Issue #2119: AI tools leave scratch state (.formal-ai/, .playwright-mcp/) in
  // the workspace. Ignoring it here keeps it out of both this check and 'git add -A'.
  await ensureAiToolScratchIgnored(tempDir, log);
  const gitStatusResult = await $({ cwd: tempDir })`git status --porcelain 2>&1`;
  const statusOutput = filterAiToolScratchFromStatus(gitStatusResult.stdout?.toString().trim() || '');

  if (!statusOutput) {
    await log('✅ No uncommitted changes found');
    return false;
  }

  await log('📝 Found uncommitted changes');
  await log('Changes:');
  for (const line of statusOutput.split('\n')) await log(`   ${line}`);

  if (autoCommit) {
    await log('💾 Auto-committing changes (--auto-commit-uncommitted-changes is enabled)...');
    const addResult = await stageAgentChanges({ $, tempDir, log });
    if (addResult.code === 0) {
      const commitResult = await $({ cwd: tempDir })`git commit -m ${'Auto-commit: Changes made through agent-commander during problem-solving session'}`;
      if (commitResult.code === 0) {
        const pushResult = await $({ cwd: tempDir })`git push origin ${branchName} 2>&1`;
        await log(pushResult.code === 0 ? '✅ Changes pushed successfully' : `⚠️ Warning: Could not push changes: ${commandOutput(pushResult)}`, { level: pushResult.code === 0 ? 'info' : 'warning' });
      }
    }
    return false;
  }

  if (autoRestartEnabled) {
    await log('\n⚠️  IMPORTANT: Uncommitted changes detected!');
    await log('   The agent-commander controlled tool made changes that were not committed.');
    await log('\n🔄 AUTO-RESTART: Restarting the tool to handle uncommitted changes...\n');
    return true;
  }

  await log('\n⚠️  Uncommitted changes detected but auto-restart is disabled.');
  return false;
};
