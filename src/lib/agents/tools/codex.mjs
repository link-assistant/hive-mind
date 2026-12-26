#!/usr/bin/env node
import { supportsCodexFlags, nativeCodexFlags, reasoningFlags, tierFlags } from '../codex/cli-flags.mjs';
import { withTaskMemory } from '../../prompts/task-memory.mjs';
import { commandOutput } from '../../runtime/errors/transient-errors.mjs';
import { recordThinking } from '../effective-thinking.mjs';
import { formatCost } from '../../github/cost-info.mjs';
import { runAutonomousTask } from '../../cli/tasks/autonomous-task.mjs';
import { buildGeolocationEnv, buildCodexGeolocationConfigArgs, withGeolocationPolicy } from '../../prompts/geolocation-policy.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';
// Standalone imports also need the launcher bootstrap.
if (typeof globalThis.use === 'undefined') await ensureUseM();
const { $: __rawDollar$ } = await use('command-stream');
// Issue #2168: retry transient git network failures (push/fetch/pull) the same
// way `gh` calls are retried, for every command run through this module's `$`.
const { wrapDollarWithGitRetry } = await import('../../git/retry.mjs');
const $ = wrapDollarWithGitRetry(__rawDollar$);
const fs = (await use('fs')).promises;
const path = (await use('path')).default;
const os = (await use('os')).default;
// Import log from general lib
import { getLogFile, log } from '../../../lib.mjs';
import { revokedOAuth, filterAuthErrors, failRevokedLogin } from '../../../codex-state/daemon.mjs';
import { codexTracePathFor, createCodexStderrLog } from '../codex/stderr-log.mjs'; // Issue #2293
// Issues #1955 / #1990: run-health analysis lives in its own module to keep this
// file under the max-lines budget. Re-exported below for backward compatibility.
import { findCodexUsageLimitMessage, getCodexErrorEventSummary, getCodexCompletionHealth, getCodexPluginProvisioningHealth, logCodexResourceSnapshot, matchCodexPluginInstallRejection, reportCodexCompletionFailure, reportCodexPluginProvisioning } from '../codex/health.mjs';
export { getCodexErrorEventSummary, getCodexCompletionHealth, getCodexPluginProvisioningHealth, matchCodexPluginInstallRejection };
import { reportError } from '../../telemetry/sentry.mjs';
import { timeouts } from '../../config/config.mjs';
import { detectUsageLimit, formatUsageLimitMessage } from '../../limits/usage-limit.mjs';
import { buildSolveResumeCommand } from '../../cli/solve/resume-command.mjs'; // Issue #942
const __codexBuildSolveResumeCmd = (argv, sessionId, tempDir) => (sessionId && argv?.url ? buildSolveResumeCommand({ issueUrl: argv.url, sessionId, tool: 'codex', model: argv.model, fallbackModel: argv.fallbackModel, tempDir }) : null);
import { sanitizeObjectStrings } from '../../logging/sanitize/unicode-sanitization.mjs';
import { firstErrorText } from '../../runtime/errors/error-text.mjs'; // Issue #2141
import { createLineBuffer } from '../../runtime/json-stream.mjs'; // Issue #2119
import { createToolCallLoopGuard, resolveRepeatedToolCallLimit } from './runtime/call-loop-guard.mjs'; // Issue #2316, #2395
import { createCodexTurnGuard, decideCodexContinuation, resolveCodexTurnLimits } from '../codex/turn-guard.mjs'; // Issue #4079
import { mapModelToId, resolveCodexReasoningEffort } from '../codex/runtime/options.mjs';
import { resolveRuntimeCodexReasoningEffort } from '../codex/runtime/reasoning.mjs';
import { buildCodexRunDiagnostics, codexRunAlreadyFailed, describeCodexLastMessageOutcome } from '../codex/runtime/run-diagnostics.mjs'; // Issue #2130
import { abortCodexCommand, buildCodexMemoryBudgetPrompt, buildCodexProcessFailure, findCodexStderrError, normalizeCodexExit } from '../codex/runtime/process-exit.mjs';
import { readCgroupMemory } from '../../cli/solve/resource-diagnostics.mjs';
import { readCodexLastMessage } from '../codex/runtime/last-message.mjs';
import { createInteractiveHandler } from '../../github/comments/interactive-mode.mjs';
import { initProgressMonitoring } from '../../github/solve/progress-monitoring.mjs';
import { ensureCodexPlaywrightMcpServer, getCodexPlaywrightMcpDisableConfigArgs } from '../../playwright/mcp.mjs';
import { fetchModelInfo } from '../../models/info.mjs';
import { buildAuthRemedyLines, buildFormalAiEnvExports, isPrepareOnly, logPreparedToolCommand, resolveFormalAiToolExecution } from '../../formal-ai/index.mjs';
import { assertFormalAiCodexConfig, classifyFormalAiCodexFailure, pinFormalAiCodexHome } from '../codex/runtime/formal-ai.mjs';
import { servedModelPricingInfo } from '../../formal-ai/pricing.mjs'; // Issue #2119, #3279
import { createToolAttribution } from '../../formal-ai/attribution.mjs'; // Issue #3279
import { classifyRetryableError, createTransientRetryBudget, retryTransientFailure as retryTransientToolFailure, waitWithCountdown } from './runtime/retry.mjs';
import { buildAuthFailureClaim, createAuthFailureRetry } from '../../auth/auth-failure-retry.mjs'; // Issue #4053
import { isEdgeBlockedResponse } from '../../limits/subscription-error.mjs';
import { createRetryProgressObserver } from './runtime/retry-progress.mjs';
import { parseSubSessionSize } from '../../cli/tasks/sub-session-size.mjs'; // Issue #1706
import { buildCodexPricingTierConfigArgs, describePricingTier, resolvePricingTier } from '../../models/pricing-tier.mjs'; // Issue #2771
import { buildCodexMemoryDisableConfigArgs, isAgentMemoryDisabled } from '../memory-policy.mjs'; // Issue #2178
import { buildCodexAuxiliaryDisableConfigArgs, buildCodexEssentialFeatureConfigArgs, isAuxiliaryModelCallsDisabled } from '../auxiliary-model-calls-policy.mjs'; // Issue #2236, #2406
import { CODEX_HOSTED_APPS_DISABLE_ARGS, CODEX_PLUGIN_SYNC_DISABLE_ARGS, CODEX_REMOTE_PLUGIN_DISABLE_ARGS } from '../config/audit.mjs'; // Issue #2190
import { getCumulativeContextInputTokens } from '../../prompts/context-fill.mjs';
import { deployHandoffSkill } from '../../prompts/handoff-skill.mjs'; // Issue #1877
import { deployPlaywrightSkill } from '../../playwright/skill.mjs'; // Issue #2190
import { assertRouterTaskAuthentication, isRouterAuthGuardRequired } from '../../router/auth-guard.mjs'; // Issue #2190
import { createRouterConnectionRunner, resolveRouterAuthenticationError, streamWithRouterAuthenticationGuard } from '../../router/command-stream.mjs';
import { applyCodexCapabilityEnv, runCodexCapabilityPreflight, verifyCodexCapabilityExecutionCatalog } from '../codex/capability-preflight.mjs'; // Issues #2074 and #2254
import { applyRepositoryPlaywrightPromptPolicy } from '../codex/repository-config.mjs'; // Issue #4248
import { createCodexResumeRolloutCheck } from '../codex/sessions.mjs'; // Issue #2888
import { resolveCodexExitUsageLimit } from '../codex/rollout-usage-limit.mjs'; // Issue #3570
import { createPullRequestBaseBranchCommandIntervention } from '../../github/pulls/pr-base-command-intervention.mjs';
import Decimal from 'decimal.js-light';
import { ensureAiToolScratchIgnored, filterAiToolScratchFromStatus } from '../ai-tool-scratch.mjs';
import { CODEX_CACHE_READ_USAGE_PATHS, CODEX_CACHE_WRITE_USAGE_PATHS, CODEX_MODEL_DIAGNOSTIC_PATHS, CODEX_REASONING_USAGE_PATHS, CODEX_USAGE_FIELD_NAMES, createCodexTokenFieldAvailability, getFirstObservedNumber, hasAnyObservedPath, hasOwnPath } from '../codex/runtime/usage-fields.mjs';
const CODEX_LONG_CONTEXT_PRICE_THRESHOLD = 272000;
const getCodexExecEnv = (verbose = false) => (verbose ? { ...process.env, RUST_LOG: 'debug' } : { ...process.env });
// Issue #2175: diagnostic-line parsing lives in its own module to keep this file
// under the 1350-line warning threshold.
import { collectCodexBoundaries, parseCodexDiagnosticLine, rebuildCodexSubSessionsFromCompactifications } from '../codex/runtime/diagnostics.mjs';
import { logFinalPrompts } from '../../logging/prompt-log.mjs';
export const createCodexTokenUsage = requestedModelId => ({
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 0,
  stepCount: 0,
  requestedModelId: requestedModelId || null,
  respondedModelId: requestedModelId || null,
  contextLimit: null,
  outputLimit: null,
  autoCompactTokenLimit: null,
  contextFillInputTokens: 0,
  peakContextUsage: 0,
  subSessions: [],
  compactifications: [],
  tokenFieldAvailability: createCodexTokenFieldAvailability(),
});
const createEmptyCodexItemUsage = () => ({
  inputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  totalTokens: null,
});
const upsertById = (items, nextItem) => {
  const existingIndex = items.findIndex(item => item.id === nextItem.id);
  if (existingIndex >= 0) {
    items[existingIndex] = { ...items[existingIndex], ...nextItem };
  } else {
    items.push(nextItem);
  }
};

const upsertCodexSubAgentCall = (subAgentCalls, item, requestedModelId = null) => {
  const nextCall = {
    id: item.id || null,
    description: item.prompt || `${item.tool || 'collab_tool_call'} via codex`,
    model: requestedModelId || null,
    tool: item.tool || null,
    senderThreadId: item.sender_thread_id || null,
    receiverThreadIds: Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [],
    agentsStates: item.agents_states || {},
    status: item.status || null,
    usage: subAgentCalls.find(call => call.id === item.id)?.usage || createEmptyCodexItemUsage(),
  };
  upsertById(subAgentCalls, nextCall);
};
const upsertCodexCommandExecution = (commandExecutions, item) => {
  upsertById(commandExecutions, {
    id: item.id || null,
    command: item.command || null,
    aggregatedOutput: item.aggregated_output || '',
    exitCode: item.exit_code ?? null,
    status: item.status || null,
  });
};
const upsertCodexFileChange = (fileChanges, item) => {
  upsertById(fileChanges, {
    id: item.id || null,
    status: item.status || null,
    changes: Array.isArray(item.changes)
      ? item.changes.map(change => ({
          path: change?.path || null,
          kind: change?.kind || null,
        }))
      : [],
  });
};
const upsertCodexMcpToolCall = (mcpToolCalls, item) => {
  upsertById(mcpToolCalls, {
    id: item.id || null,
    server: item.server || null,
    tool: item.tool || null,
    arguments: item.arguments ?? null,
    result: item.result ?? null,
    error: item.error ?? null,
    status: item.status || null,
  });
};

const upsertCodexWebSearch = (webSearches, item) => {
  upsertById(webSearches, {
    id: item.id || null,
    searchId: item.id || null,
    query: item.query || null,
    action: item.action || null,
  });
};
const upsertCodexTodoList = (todoLists, item) => {
  upsertById(todoLists, {
    id: item.id || null,
    items: Array.isArray(item.items)
      ? item.items.map(todo => ({
          text: todo?.text || '',
          completed: !!todo?.completed,
        }))
      : [],
  });
};
const upsertCodexItemError = (itemErrors, item) => {
  upsertById(itemErrors, {
    id: item.id || null,
    message: item.message || '',
  });
};
// Issue #2136: `codex exec --json` writes its NDJSON protocol to **stdout** only.
// Its stderr carries OTEL tracing text (RUST_LOG=debug under --verbose), and each
// `codex.tool_result` record dumps the raw stdout of the command codex just ran —
// so a task driving another agent CLI replays that agent's NDJSON verbatim inside
// the trace. Feeding stderr through this parser counted the nested agent's
// `turn.started` as codex's own, and the #1990 completion gate then failed a run
// that had actually completed (see docs/case-studies/issue-2136).
//
// Fix: only stdout is trusted as protocol. Stderr is still scanned for the
// text-only diagnostics that legitimately live there (token/model diagnostics,
// the #2102 plugin-install rejection), but protocol-shaped JSON found there is
// counted into `telemetryEventCounts` and otherwise ignored — it never touches
// eventCounts, sessionId, usage or the error buckets.
export const parseCodexExecJsonOutput = (output, state = {}, requestedModelId = null, { source = 'stdout', onEvent = null } = {}) => {
  const isProtocolStream = source === 'stdout';
  const nextState = {
    sessionId: state.sessionId || null,
    authError: state.authError || false,
    resultSummary: state.resultSummary || '',
    tokenUsage: state.tokenUsage || createCodexTokenUsage(requestedModelId),
    eventCounts: state.eventCounts || {},
    itemTypeCounts: state.itemTypeCounts || {},
    subAgentCalls: state.subAgentCalls || [],
    reasoningSummaries: state.reasoningSummaries || [],
    commandExecutions: state.commandExecutions || [],
    fileChanges: state.fileChanges || [],
    mcpToolCalls: state.mcpToolCalls || [],
    webSearches: state.webSearches || [],
    todoLists: state.todoLists || [],
    itemErrors: state.itemErrors || [],
    turnFailures: state.turnFailures || [],
    streamErrors: state.streamErrors || [],
    pluginInstallRejections: state.pluginInstallRejections || [],
    observedUsageFieldSets: state.observedUsageFieldSets || [],
    observedModelDiagnosticPaths: state.observedModelDiagnosticPaths || [],
    // Issue #2136: protocol-shaped JSON seen on a non-protocol stream (telemetry
    // echo), kept for diagnostics only.
    telemetryEventCounts: state.telemetryEventCounts || {},
    // Issue #2136: ordered turn lifecycle from the protocol stream, so the
    // completion gate can ask "did the last turn finish?" instead of comparing
    // counts that an echoed `turn.started` can skew.
    turnLifecycle: state.turnLifecycle || [],
    // Issue #2140: `thread.started` records seen on the protocol stream that
    // announce a thread id other than this session's. Codex only starts one
    // thread per `codex exec`, so a second id is proof that something echoed
    // another agent's protocol into ours — the one turn event that carries an
    // identity we can check. Diagnostics only; the gate stays order-based.
    foreignThreadIds: state.foreignThreadIds || [],
  };
  nextState.tokenUsage.tokenFieldAvailability ||= createCodexTokenFieldAvailability();
  if (!Array.isArray(nextState.tokenUsage.subSessions)) nextState.tokenUsage.subSessions = [];
  if (!Array.isArray(nextState.tokenUsage.compactifications)) nextState.tokenUsage.compactifications = [];
  nextState.tokenUsage.autoCompactTokenLimit ??= null;
  const observedModelPaths = new Set(nextState.observedModelDiagnosticPaths);

  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    let data;
    try {
      data = sanitizeObjectStrings(JSON.parse(line));
    } catch {
      // Structured command output and prompts may quote diagnostic settings.
      parseCodexDiagnosticLine(line, nextState.tokenUsage);
      // Issue #2102: `request_plugin_install` is a codex builtin, so its rejection
      // never arrives as an NDJSON item — it only exists in the interleaved OTEL
      // text stream, which is exactly the set of lines that fail to parse here.
      const rejection = matchCodexPluginInstallRejection(line);
      if (rejection) nextState.pluginInstallRejections.push(rejection);
      continue;
    }
    // Issue #1968: a stream line that parses to a bare `null` (or any non-object
    // JSON primitive such as a number/string/boolean) must not crash the parser.
    // Codex echoes the stdout of every command it runs back into its own NDJSON
    // stream (see issue #1955), so a target repo that prints a standalone `null`
    // line surfaces here as `JSON.parse('null') === null`. Accessing `data.type`
    // on that null threw "Cannot read properties of null (reading 'type')" and
    // aborted the entire solve. Real Codex events are always JSON objects, so any
    // non-object line is safely ignored.
    if (data === null || typeof data !== 'object') continue;
    const eventType = typeof data.type === 'string' ? data.type : 'unknown';

    // Issue #2136: a protocol-shaped object on a non-protocol stream is echoed
    // telemetry, never a codex event. Count it for diagnostics and move on.
    if (!isProtocolStream) {
      nextState.telemetryEventCounts[eventType] = (nextState.telemetryEventCounts[eventType] || 0) + 1;
      continue;
    }
    onEvent?.(data);
    nextState.eventCounts[eventType] = (nextState.eventCounts[eventType] || 0) + 1;
    if (eventType === 'turn.started' || eventType === 'turn.completed' || eventType === 'turn.failed') {
      nextState.turnLifecycle.push(eventType);
    }
    if (eventType === 'thread.started' && typeof data.thread_id === 'string' && !nextState.sessionId) {
      nextState.sessionId = data.thread_id;
    } else if (eventType === 'thread.started' && typeof data.thread_id === 'string' && data.thread_id !== nextState.sessionId) {
      // Issue #2140: a foreign thread id on the protocol stream is echoed
      // output, not a second codex session. Record it once so a run that ends
      // up disputed can be settled from the log alone.
      if (!nextState.foreignThreadIds.includes(data.thread_id)) nextState.foreignThreadIds.push(data.thread_id);
    } else if (!nextState.sessionId && typeof data.session_id === 'string') {
      nextState.sessionId = data.session_id;
    }
    for (const [pathName, getter] of CODEX_MODEL_DIAGNOSTIC_PATHS) {
      if (typeof getter(data) === 'string') observedModelPaths.add(pathName);
    }

    // Issue #2141: these payloads are not always strings. Requiring `typeof …
    // === 'string'` dropped every object-shaped failure — a dropped
    // `turn.failed` reads as a success — and interpolating one would have
    // published "[object Object]". Render it as text instead.
    const streamErrorText = eventType === 'error' ? firstErrorText([data.message, data.error]) : '';
    if (streamErrorText) {
      if ((streamErrorText.includes('401') || streamErrorText.includes('Unauthorized')) && !isEdgeBlockedResponse(streamErrorText)) nextState.authError = true;
      nextState.streamErrors.push({ message: streamErrorText });
    }
    const turnFailureText = eventType === 'turn.failed' ? firstErrorText([data.error, data.message]) : '';
    if (turnFailureText) {
      if ((turnFailureText.includes('401') || turnFailureText.includes('Unauthorized')) && !isEdgeBlockedResponse(turnFailureText)) nextState.authError = true;
      nextState.turnFailures.push({ message: turnFailureText });
    }
    if (eventType === 'turn.completed' && data.usage && typeof data.usage === 'object') {
      const inputTokens = getFirstObservedNumber(data.usage, ['input_tokens']);
      const cachedInputTokens = getFirstObservedNumber(data.usage, CODEX_CACHE_READ_USAGE_PATHS);
      const cacheWriteTokens = getFirstObservedNumber(data.usage, CODEX_CACHE_WRITE_USAGE_PATHS);
      const outputTokens = getFirstObservedNumber(data.usage, ['output_tokens']);
      const reasoningTokens = getFirstObservedNumber(data.usage, CODEX_REASONING_USAGE_PATHS);
      if (hasOwnPath(data.usage, 'input_tokens')) nextState.tokenUsage.tokenFieldAvailability.inputTokens = true;
      if (hasAnyObservedPath(data.usage, CODEX_CACHE_READ_USAGE_PATHS)) nextState.tokenUsage.tokenFieldAvailability.cacheReadTokens = true;
      if (hasAnyObservedPath(data.usage, CODEX_CACHE_WRITE_USAGE_PATHS)) nextState.tokenUsage.tokenFieldAvailability.cacheWriteTokens = true;
      if (hasOwnPath(data.usage, 'output_tokens')) nextState.tokenUsage.tokenFieldAvailability.outputTokens = true;
      if (hasAnyObservedPath(data.usage, CODEX_REASONING_USAGE_PATHS)) nextState.tokenUsage.tokenFieldAvailability.reasoningTokens = true;
      const nonCachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
      nextState.tokenUsage.inputTokens += nonCachedInputTokens;
      nextState.tokenUsage.cacheReadTokens += cachedInputTokens;
      nextState.tokenUsage.cacheWriteTokens += cacheWriteTokens;
      nextState.tokenUsage.outputTokens += outputTokens;
      nextState.tokenUsage.reasoningTokens += reasoningTokens;
      nextState.tokenUsage.totalTokens = nextState.tokenUsage.inputTokens + nextState.tokenUsage.cacheReadTokens + nextState.tokenUsage.outputTokens + nextState.tokenUsage.cacheWriteTokens;
      nextState.tokenUsage.stepCount += 1;
      const turnContextUsage = inputTokens + cacheWriteTokens;
      if (turnContextUsage > (nextState.tokenUsage.peakContextUsage || 0)) {
        nextState.tokenUsage.peakContextUsage = turnContextUsage;
      }
      const turnContextFill = getCumulativeContextInputTokens({
        inputTokens: nonCachedInputTokens,
        cacheWriteTokens,
      });
      if (turnContextFill > (nextState.tokenUsage.contextFillInputTokens || 0)) {
        nextState.tokenUsage.contextFillInputTokens = turnContextFill;
      }

      const usageFieldSet = CODEX_USAGE_FIELD_NAMES.filter(fieldName => hasOwnPath(data.usage, fieldName));
      if (usageFieldSet.length > 0) nextState.observedUsageFieldSets.push(usageFieldSet);
    }
    const item = data.item;
    const itemType = typeof item?.type === 'string' ? item.type : null;
    if (itemType) nextState.itemTypeCounts[itemType] = (nextState.itemTypeCounts[itemType] || 0) + 1;
    if ((eventType === 'item.completed' || eventType === 'item.updated') && itemType === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
      nextState.resultSummary = item.text;
    }
    if ((eventType === 'item.completed' || eventType === 'item.updated') && itemType === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
      nextState.reasoningSummaries.push(item.text);
    }
    if ((eventType === 'item.completed' || eventType === 'item.updated') && itemType === 'collab_tool_call' && item && typeof item === 'object') {
      upsertCodexSubAgentCall(nextState.subAgentCalls, item, requestedModelId);
    }

    if ((eventType === 'item.started' || eventType === 'item.updated' || eventType === 'item.completed') && itemType === 'command_execution' && item && typeof item === 'object') {
      upsertCodexCommandExecution(nextState.commandExecutions, item);
    }
    if ((eventType === 'item.started' || eventType === 'item.updated' || eventType === 'item.completed') && itemType === 'file_change' && item && typeof item === 'object') {
      upsertCodexFileChange(nextState.fileChanges, item);
    }
    if ((eventType === 'item.started' || eventType === 'item.updated' || eventType === 'item.completed') && itemType === 'mcp_tool_call' && item && typeof item === 'object') {
      upsertCodexMcpToolCall(nextState.mcpToolCalls, item);
    }
    if ((eventType === 'item.started' || eventType === 'item.updated' || eventType === 'item.completed') && itemType === 'web_search' && item && typeof item === 'object') {
      upsertCodexWebSearch(nextState.webSearches, item);
    }
    if ((eventType === 'item.started' || eventType === 'item.updated' || eventType === 'item.completed') && itemType === 'todo_list' && item && typeof item === 'object') {
      upsertCodexTodoList(nextState.todoLists, item);
    }

    if ((eventType === 'item.started' || eventType === 'item.updated' || eventType === 'item.completed') && itemType === 'error' && item && typeof item === 'object') {
      upsertCodexItemError(nextState.itemErrors, item);
    }
  }
  rebuildCodexSubSessionsFromCompactifications(nextState.tokenUsage);
  nextState.observedModelDiagnosticPaths = [...observedModelPaths];
  return nextState;
};
export const buildCodexResultModelUsage = (modelId, tokenUsage, pricingInfo = null) => {
  if (!modelId || !tokenUsage) return null;
  return {
    [modelId]: {
      inputTokens: tokenUsage.inputTokens || 0,
      cacheCreationTokens: tokenUsage.cacheWriteTokens || 0,
      cacheReadTokens: tokenUsage.cacheReadTokens || 0,
      outputTokens: tokenUsage.outputTokens || 0,
      modelName: pricingInfo?.modelName || modelId,
      modelInfo: pricingInfo?.modelInfo || null,
      contextFillInputTokens: tokenUsage.contextFillInputTokens || getCumulativeContextInputTokens(tokenUsage),
      peakContextUsage: tokenUsage.peakContextUsage || 0,
      costUSD: pricingInfo?.totalCostUSD ?? null,
    },
  };
};
const toCost = (tokens, pricePerMillion) => {
  if (!Number.isFinite(tokens) || !Number.isFinite(pricePerMillion)) return 0;
  return new Decimal(tokens).mul(pricePerMillion).div(1_000_000).toNumber();
};

const buildCodexPricingFallback = (modelId, tokenUsage, error = null) => ({
  modelId,
  modelName: modelId,
  provider: 'OpenAI',
  tokenUsage,
  modelInfo: null,
  totalCostUSD: null,
  error,
});
export const calculateCodexPricingFromModelInfo = (modelId, tokenUsage, modelInfo) => {
  if (!modelId) return null;
  if (!tokenUsage) return buildCodexPricingFallback(modelId, null);
  if (!modelInfo?.cost) return buildCodexPricingFallback(modelId, tokenUsage, 'Model pricing not found in models.dev API');
  const standardCost = modelInfo.cost;
  const usesLongContextPricing = !!standardCost.context_over_200k && (tokenUsage.peakContextUsage || 0) > CODEX_LONG_CONTEXT_PRICE_THRESHOLD;
  const cost = usesLongContextPricing ? { ...standardCost, ...standardCost.context_over_200k } : standardCost;
  const pricing = {
    inputPerMillion: cost.input || 0,
    outputPerMillion: cost.output || 0,
    cacheReadPerMillion: cost.cache_read || 0,
    cacheWritePerMillion: cost.cache_write ?? cost.input ?? 0,
    reasoningPerMillion: cost.reasoning || 0,
  };
  const breakdown = {
    input: toCost(tokenUsage.inputTokens || 0, pricing.inputPerMillion),
    output: toCost(tokenUsage.outputTokens || 0, pricing.outputPerMillion),
    cacheRead: toCost(tokenUsage.cacheReadTokens || 0, pricing.cacheReadPerMillion),
    cacheWrite: toCost(tokenUsage.cacheWriteTokens || 0, pricing.cacheWritePerMillion),
    reasoning: toCost(tokenUsage.reasoningTokens || 0, pricing.reasoningPerMillion),
  };
  const totalCostUSD = Object.values(breakdown).reduce((sum, value) => new Decimal(sum).plus(value).toNumber(), 0);

  tokenUsage.contextLimit = tokenUsage.contextLimit || modelInfo.limit?.context || null;
  tokenUsage.outputLimit = tokenUsage.outputLimit || modelInfo.limit?.output || null;
  return {
    modelId,
    modelName: modelInfo.name || modelId,
    provider: modelInfo.provider || 'OpenAI',
    tokenUsage,
    modelInfo,
    pricing,
    breakdown,
    totalCostUSD,
    usesLongContextPricing,
    longContextThreshold: usesLongContextPricing ? CODEX_LONG_CONTEXT_PRICE_THRESHOLD : null,
  };
};
export const calculateCodexPricing = async (modelId, tokenUsage) => {
  if (!modelId) return null;
  // Issue #2119: a Formal AI session is served by the local Link.Assistant
  // model server, so OpenAI pricing must not be applied to it.
  const servedPricing = servedModelPricingInfo(modelId, tokenUsage); // Issue #3279: one registry keyed by the served model
  if (servedPricing) return servedPricing;
  try {
    const modelInfo = await fetchModelInfo(modelId, { preferredProviderIds: ['openai'] });
    return calculateCodexPricingFromModelInfo(modelId, tokenUsage, modelInfo);
  } catch (error) {
    return buildCodexPricingFallback(modelId, tokenUsage, error.message);
  }
};
// Function to validate Codex CLI connection
export const validateCodexConnection = async (model = 'default', verbose = false, { useRouter = false, codexProvider = null } = {}) => {
  const runConnection = createRouterConnectionRunner({ $, tool: 'codex', useRouter, log });
  const checkRouter = env => assertRouterTaskAuthentication({ tool: 'codex', env: { ...env, ...(useRouter ? { HIVE_MIND_USE_ROUTER: '1' } : {}) } });
  checkRouter(process.env);
  const { resolveCodexConnectionModel } = await import('../codex/launch-model.mjs');
  const mappedModel = await resolveCodexConnectionModel(model, { useRouter, codexProvider, log });
  if (!mappedModel) return false;
  const { reasoningEffort, rolloutTokenBudget } = await resolveRuntimeCodexReasoningEffort({ model: mappedModel, codexPath: 'codex', useRouter, _codexProvider: codexProvider }, { log });
  let native = false;

  try {
    await log('🔍 Validating Codex CLI connection...');
    // Check if Codex CLI is installed and get version
    try {
      checkRouter(process.env);
      const versionResult = await runConnection`timeout ${Math.floor(timeouts.codexCli / 1000)} codex --version`;
      if (versionResult.code === 0) {
        const version = versionResult.stdout?.toString().trim();
        native = supportsCodexFlags(version);
        await log(`📦 Codex CLI version: ${version}`);
      }
    } catch (versionError) {
      if (versionError.routerAuthViolation) throw versionError;
      await log(`⚠️  Codex CLI version check failed (${versionError.code}), proceeding with connection test...`);
    }
    // Test basic Codex functionality with a simple "echo hi" command
    // Using exec mode with JSON output for validation
    const connectionEnv = { ...getCodexExecEnv(verbose), ...buildGeolocationEnv() };
    checkRouter(connectionEnv);
    const geolocationArgs = buildCodexGeolocationConfigArgs();
    const runValidation = createRouterConnectionRunner({ $, tool: 'codex', useRouter, log, env: () => connectionEnv });
    const reasoningArgs = reasoningFlags(native, reasoningEffort, false);
    if (rolloutTokenBudget) reasoningArgs.push('-c', `rollout_token_budget=${rolloutTokenBudget}`);
    const testResult = await runValidation`printf "echo hi" | timeout ${Math.floor(timeouts.codexCli / 1000)} codex exec --model ${mappedModel} --json --skip-git-repo-check ${reasoningArgs} ${geolocationArgs} --dangerously-bypass-approvals-and-sandbox`;
    if (testResult.code !== 0) {
      const stderr = testResult.stderr?.toString() || '';
      const stdout = testResult.stdout?.toString() || '';
      if (revokedOAuth(stderr) || revokedOAuth(stdout)) await failRevokedLogin(log);
      // Codex CLI may return auth errors in JSON format on stdout
      if (stderr.includes('auth') || stderr.includes('login') || stdout.includes('Not logged in') || stdout.includes('401 Unauthorized')) {
        const authError = new Error('Codex authentication failed - 401 Unauthorized');
        authError.isAuthError = true;
        await log('❌ Codex authentication failed', { level: 'error' });
        for (const line of buildAuthRemedyLines({ model, vendorRemedy: 'Please run: codex login' })) await log(line, { level: 'error' });
        throw authError;
      }

      await log(`❌ Codex validation failed with exit code ${testResult.code}`, { level: 'error' });
      if (stderr) await log(`   Error: ${stderr.trim()}`, { level: 'error' });
      if (stdout && !stderr) await log(`   Output: ${stdout.trim()}`, { level: 'error' });
      return false;
    }
    // Success
    await log('✅ Codex CLI connection validated successfully');
    return true;
  } catch (error) {
    if (error.routerAuthViolation) throw error;
    await log(`❌ Failed to validate Codex CLI connection: ${error.message}`, { level: 'error' });
    await log('   💡 Make sure Codex CLI is installed and accessible', { level: 'error' });
    return false;
  }
};
// Function to handle Codex runtime switching (if applicable)
export const handleCodexRuntimeSwitch = async () => {
  // Codex is typically run as a CLI tool, runtime switching may not be applicable
  // This function can be used for any runtime-specific configurations if needed
  await log('ℹ️  Codex runtime handling not required for this operation');
};

/** Check if Playwright MCP is available and connected to Codex @returns {Promise<boolean>} */
export const checkPlaywrightMcpAvailability = ensureCodexPlaywrightMcpServer;
// Main function to execute Codex with prompts and settings
export const executeCodex = async params => runAutonomousTask('codex', params, runWithPreflight);
const runWithPreflight = async (params, taskEnv) => {
  const { issueUrl, issueNumber, prNumber, prUrl, branchName, tempDir, workspaceTmpDir, isContinueMode, mergeStateStatus, forkedRepo, feedbackLines, cloneStatusLines, forkActionsUrl, owner, repo, argv, log, formatAligned, getResourceSnapshot, codexPath = 'codex', $ } = params;
  if (argv.promptSubagentsViaAgentCommander) {
    try {
      await $`which start-agent`;
      argv.agentCommanderInstalled = true;
    } catch {
      argv.agentCommanderInstalled = false;
      await log('⚠️  agent-commander not installed; prompt guidance will be skipped (npm i -g @link-assistant/agent-commander)');
    }
  }
  // Import prompt building functions from lib/prompts/codex.mjs
  const { buildUserPrompt, buildSystemPrompt } = await import('../../prompts/codex.mjs');
  const { checkModelVisionCapability } = await import('./claude.mjs');
  const mappedModel = argv._codexProvider || argv.model === argv._configuredProviderModel ? argv.model : mapModelToId(argv.model);
  const modelSupportsVision = await checkModelVisionCapability(mappedModel);
  if (argv.verbose) {
    await log(`👁️  Model vision capability: ${modelSupportsVision ? 'supported' : 'not supported'}`, { verbose: true });
  }

  await applyRepositoryPlaywrightPromptPolicy({ argv, projectDir: tempDir, log });
  // Build the user prompt
  const prompt = buildUserPrompt({
    issueUrl,
    issueNumber,
    prNumber,
    prUrl,
    branchName,
    tempDir,
    workspaceTmpDir,
    isContinueMode,
    mergeStateStatus,
    forkedRepo,
    feedbackLines,
    cloneStatusLines,
    forkActionsUrl,
    owner,
    repo,
    argv,
  });
  // Build the system prompt
  const systemPrompt = buildSystemPrompt({
    owner,
    repo,
    issueNumber,
    prNumber,
    branchName,
    tempDir,
    workspaceTmpDir,
    isContinueMode,
    forkedRepo,
    argv,
    modelSupportsVision,
  });
  // Log prompt details in verbose mode
  if (argv.verbose) {
    await log('\n📝 Final prompt structure:', { verbose: true });
    await log(`   Characters: ${prompt.length}`, { verbose: true });
    await log(`   System prompt characters: ${systemPrompt.length}`, { verbose: true });
    if (feedbackLines && feedbackLines.length > 0) {
      await log('   Feedback info: Included', { verbose: true });
    }
    // The full prompts are logged where they are sent (logFinalPrompts), dry runs included.
  }
  // Issue #1877: deploy the experimental HANDOFF.md Agent Skill so Codex loads
  // it natively from .agents/skills/handoff/SKILL.md (no-op unless --use-handoff).
  await deployHandoffSkill({ tempDir, argv, log, $ });
  // Issue #2190: optional Playwright CLI skill (default is Playwright MCP only).
  await deployPlaywrightSkill({ tempDir, argv, log, $ });
  const codexBaseEnv = { ...getCodexExecEnv(argv.verbose), ...buildGeolocationEnv(argv), ...taskEnv };
  // Issue #2102: the target repository's own agent instruction files are part of
  // the requirement corpus, so the preflight needs the checkout; `--require-codex-plugin`
  // is the explicit escape hatch for requirements no document states.
  const capabilityPreflight = await runCodexCapabilityPreflight({ owner, repo, issueNumber, projectDir: tempDir, codexPath, log, env: codexBaseEnv, requiredPlugins: argv.requireCodexPlugin });
  try {
    return await executeCodexCommand({
      tempDir,
      branchName,
      prompt,
      systemPrompt,
      argv,
      log,
      formatAligned,
      getResourceSnapshot,
      forkedRepo,
      feedbackLines,
      codexPath,
      $,
      owner,
      repo,
      prNumber,
      issueNumber, // Issue #3279: attribution evidence path and trailers
      prUrl,
      capabilityPreflight: { ...capabilityPreflight, codexBaseEnv },
    });
  } finally {
    await capabilityPreflight.dispose({ preserveAudit: true });
  }
};

// The preflight owner already scoped and verified this exact environment.
export const executeCodexCommand = async params => (params.capabilityPreflight?.codexBaseEnv ? runTask(params, {}) : runAutonomousTask('codex', params, runTask));

const runTask = async (params, taskEnv) => {
  const getCgroupMemory = params.readCgroupMemory || readCgroupMemory;
  const { tempDir, branchName, prompt, systemPrompt: originalSystemPrompt, argv, log, formatAligned, getResourceSnapshot, forkedRepo, feedbackLines, codexPath, $, owner, repo, prNumber, issueNumber = null, prUrl = null, createAttributionSession, capabilityPreflight, calculatePricing = calculateCodexPricing, waitForRetryDelay = waitWithCountdown, verifyCapabilityExecutionCatalog = verifyCodexCapabilityExecutionCatalog } = params;
  const systemPrompt = withGeolocationPolicy(originalSystemPrompt, argv);
  const shellQuote = value => `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  const expectedBaseBranch = String(argv?.baseBranch || '').trim();
  const codexAttribution = await createToolAttribution({ tool: 'codex', argv, repositoryPath: tempDir, issueNumber, prNumber, prUrl, log, createAttributionSession }); // Issue #3279: `--tool agent`'s attribution, fed from `codex exec --json`
  // Retry configuration
  let retryCount = 0;
  // Issue #2169: retries are bounded by a wall-clock budget (12 h by default, configurable via
  // HIVE_MIND_TRANSIENT_ERROR_RETRY_BUDGET_MS) instead of a low attempt count.
  const transientRetryBudget = createTransientRetryBudget();
  const retryProgress = createRetryProgressObserver({
    tool: 'codex',
    budget: transientRetryBudget,
    argv,
    onRecovery: () => {
      retryCount = 0;
    },
    log,
  });
  const authFailureRetry = createAuthFailureRetry({ tool: 'codex', budget: transientRetryBudget, log }); // Issue #4053: re-check a bare 401 before stopping
  const retryTransientFailure = async (retryableError, sessionId) => {
    const allowed = await retryTransientToolFailure({ tool: 'codex', retryableError, sessionId, argv, log, budget: transientRetryBudget, retryCount, waitForRetryDelay });
    if (allowed) retryCount++;
    return allowed;
  };
  let baseBranchInterventionPrompt = null;
  let baseBranchInterventionResumeCount = 0;
  // Issue #4079: degenerate output, max_output_tokens and over-long turns resume the session.
  const codexTurnLimits = resolveCodexTurnLimits();
  const codexTurnGuardCounters = { truncation: 0, splits: 0 };
  let codexContinuationPrompt = null;
  // Issue #2888: a recovery run may resume a thread whose rollout is not here.
  const resumeRolloutExists = createCodexResumeRolloutCheck();
  const executeWithRetry = async () => {
    // Execute codex command from the cloned repository directory
    if (retryCount === 0) {
      await log(`\n${formatAligned('🤖', 'Executing Codex:', argv.model.toUpperCase())}`);
    } else {
      await log(`\n${formatAligned('🔄', 'Retry attempt:', `${retryCount} (${transientRetryBudget.describeProgress()})`)}`);
    }
    if (argv.verbose) {
      await log(`   Model: ${argv.model}`, { verbose: true });
      await log(`   Working directory: ${tempDir}`, { verbose: true });
      await log(`   Branch: ${branchName}`, { verbose: true });
      await log(`   Prompt length: ${prompt.length} chars`, { verbose: true });
      await log(`   System prompt length: ${systemPrompt.length} chars`, { verbose: true });
      if (feedbackLines && feedbackLines.length > 0) {
        await log(`   Feedback info included: Yes (${feedbackLines.length} lines)`, { verbose: true });
      } else {
        await log('   Feedback info included: No', { verbose: true });
      }
    }

    // Take resource snapshot before execution
    const resourcesBefore = await getResourceSnapshot();
    await log('📈 System resources before execution:', { verbose: true });
    await log(`   Memory: ${resourcesBefore.memory.split('\n')[1]}`, { verbose: true });
    await log(`   Load: ${resourcesBefore.load}`, { verbose: true });
    let execCommand;
    let routerStream;
    let codexTurnGuard;
    const mappedModel = argv._codexProvider || argv.model === argv._configuredProviderModel ? argv.model : mapModelToId(argv.model);
    const codexEnv = applyCodexCapabilityEnv(capabilityPreflight?.codexBaseEnv || getCodexExecEnv(argv.verbose), {
      codexHome: capabilityPreflight?.codexHome,
      baseCodexHome: capabilityPreflight?.baseCodexHome,
      sqliteHome: capabilityPreflight?.sqliteHome,
    });
    Object.assign(codexEnv, buildGeolocationEnv(argv), taskEnv);
    const { reasoningEffort, source: reasoningEffortSource, rolloutTokenBudget } = await resolveRuntimeCodexReasoningEffort({ ...argv, model: mappedModel, codexPath }, { log, env: codexEnv });
    recordThinking(argv, reasoningEffort);
    let isResumeMode = !!argv.resume;
    // Issue #2130: run the native CLI against a local Formal AI server (no argv wrapper); `codexEnv` seeds the isolated CODEX_HOME.
    const toolInvocation = await resolveFormalAiToolExecution({ tool: 'codex', model: argv.model, toolPath: codexPath, workdir: tempDir, log, verbose: argv.verbose, prepareOnly: isPrepareOnly(argv), env: codexEnv });
    Object.assign(toolInvocation.env, buildGeolocationEnv(argv));
    // Issue #2130: "run codex login" is wrong advice for a Formal-AI-served model.
    const codexAuthRemedyLines = buildAuthRemedyLines({ model: argv.model, vendorRemedy: 'Please run: codex login' });
    // Formal AI writes its provider block into an isolated Codex home; the preflight rewrites the
    // scoped config every iteration, so copy the block in again and pin that verified home (#2254).
    await pinFormalAiCodexHome({ toolInvocation, capabilityPreflight, log });
    // Ordinary `sh -lc` runs source the operator profile. Re-export the verified scope in
    // the command itself as well as the process environment so a stale profile
    // assignment cannot swap CODEX_HOME after the final probe.
    if (capabilityPreflight?.codexHome) {
      Object.assign(toolInvocation.env, applyCodexCapabilityEnv({}, capabilityPreflight));
    }
    Object.assign(codexEnv, toolInvocation.env);
    if (argv.useRouter === true) codexEnv.HIVE_MIND_USE_ROUTER = '1';
    await codexAttribution.prepareEnv(codexEnv); // Issue #3279: hooks via GIT_CONFIG_*, kept by Codex's default shell_environment_policy
    if (capabilityPreflight?.codexHome) {
      const verified = await verifyCapabilityExecutionCatalog({ capabilityPreflight, projectDir: tempDir, codexPath, env: codexEnv, log });
      Object.assign(capabilityPreflight, verified);
    }
    // Issue #2888: `codex exec resume` of a thread with no rollout in the
    // repository-scoped CODEX_HOME fails at once (a run in a new container);
    // start a new session on the same branch instead.
    const scopedResumeId = isResumeMode && capabilityPreflight?.codexHome ? argv.resume : null;
    if (!(await resumeRolloutExists({ threadId: scopedResumeId, codexHome: codexEnv.CODEX_HOME, log })) && scopedResumeId) {
      argv.resume = null;
      isResumeMode = false;
    }
    // For Codex, we combine system and user prompts into a single message
    // Codex doesn't have separate system prompt support in CLI mode
    const promptForAttempt = [prompt, baseBranchInterventionPrompt, codexContinuationPrompt].filter(Boolean).join('\n\n') + (baseBranchInterventionPrompt || codexContinuationPrompt ? '\n' : '');
    const cgroupBefore = getCgroupMemory();
    await log(`📈 Codex cgroup memory before execution: ${JSON.stringify(cgroupBefore)}`, { verbose: true });
    const memoryAwareSystem = process.env.HIVE_MIND_PARENT_SESSION_ID ? withTaskMemory(systemPrompt, cgroupBefore) : [systemPrompt, buildCodexMemoryBudgetPrompt(cgroupBefore)].filter(Boolean).join('\n\n');
    const combinedPrompt = [memoryAwareSystem, promptForAttempt].filter(Boolean).join('\n\n');
    // Write the combined prompt to a file for stdin redirection
    // Use OS temporary directory instead of repository workspace to avoid polluting the repo
    const promptFile = path.join(os.tmpdir(), `codex_prompt_${Date.now()}_${process.pid}.txt`);
    const lastMessageFile = path.join(os.tmpdir(), `codex_last_message_${Date.now()}_${process.pid}.txt`);
    await fs.writeFile(promptFile, combinedPrompt);
    await logFinalPrompts({ log, tool: 'codex', prompts: [{ kind: 'combined', text: combinedPrompt, delivery: `stdin from file ${promptFile}`, keepEmpty: true }] }); // PR #4083 feedback
    await log(`   Resolved model ID: ${mappedModel}`, { verbose: true });
    await log(`   Execution mode: ${isResumeMode ? 'resume' : 'new exec'}`, { verbose: true });
    await log(`   Prompt file: ${promptFile}`, { verbose: true });
    await log(`   Last message file: ${lastMessageFile}`, { verbose: true });
    if (argv.verbose && codexEnv.RUST_LOG) {
      await log(`   Codex debug env: RUST_LOG=${codexEnv.RUST_LOG}`, { verbose: true });
    }

    // Build codex command arguments once so the logged command matches the executed command.
    const nativeFlags = await nativeCodexFlags(codexPath, codexEnv);
    let codexArgs = 'exec';
    if (isResumeMode) {
      await log(`🔄 Resuming from session: ${argv.resume}`);
      codexArgs += ` -C ${shellQuote(tempDir)} resume ${shellQuote(argv.resume)} --model ${shellQuote(mappedModel)}`;
    } else {
      codexArgs += ` --model ${shellQuote(mappedModel)}`;
    }
    // Issue #2259: discovery and execution must read the same CODEX_HOME. Formal
    // AI strips MCP tables from its task config, so probing the operator home
    // here would recreate an orphan `enabled=false` table in the task config.
    const codexPlaywrightMcpDisableConfigArgs = argv.playwrightMcp === false ? await getCodexPlaywrightMcpDisableConfigArgs({ log, env: codexEnv }) : [];
    for (const arg of codexPlaywrightMcpDisableConfigArgs) {
      codexArgs += ` ${shellQuote(arg)}`;
    }
    codexArgs += ` --json --skip-git-repo-check -o ${shellQuote(lastMessageFile)}`;
    for (const arg of reasoningFlags(nativeFlags, reasoningEffort)) codexArgs += ' ' + shellQuote(arg);
    // Issue #2027: pair GPT-5.6 Sol's multi-agent `ultra` effort with a rollout token budget cap so it stays predictable and does not run away on cost.
    if (rolloutTokenBudget) codexArgs += ` -c ${shellQuote(`rollout_token_budget=${rolloutTokenBudget}`)}`;
    codexArgs += ' --dangerously-bypass-approvals-and-sandbox';
    // Issue #1706/#2771: -c overrides for --sub-session-size, the 272K short window and the standard service tier (so a catalog `default_service_tier: "priority"` never applies silently).
    const codexPricingTier = resolvePricingTier({ tool: 'codex', model: argv.model, modelId: mappedModel, disable1mContext: argv.disable1mContext, subSessionSize: argv.subSessionSize, speed: argv.speed });
    let parsedSubSessionSize;
    try {
      parsedSubSessionSize = parseSubSessionSize(argv.subSessionSize);
    } catch (parseError) {
      await log(`⚠️  ${parseError.message}`, { level: 'warn' });
      parsedSubSessionSize = { kind: 'default', tokens: null, percent: null, raw: '' };
    }
    let codexContextWindowTokens = null;
    if (parsedSubSessionSize.kind === 'percent' && codexPricingTier.longContext) {
      try {
        const codexModelMeta = await fetchModelInfo(mappedModel, { preferredProviderIds: ['openai'] });
        codexContextWindowTokens = codexModelMeta?.limit?.context || null;
      } catch {
        codexContextWindowTokens = null;
      }
    }
    const { serviceTierArgs, contextWindowArgs: disable1mArgs, subSessionSizeArgs, capped: subSessionSizeCapped } = buildCodexPricingTierConfigArgs({ tier: codexPricingTier, parsedSubSessionSize, contextWindow: codexContextWindowTokens });
    argv._compaction = { window: codexPricingTier.longContext ? codexContextWindowTokens : codexPricingTier.shortContextTokens, limit: subSessionSizeArgs.at(-1)?.split('=')[1], capped: subSessionSizeCapped };
    // --service-tier belongs to exec, before the resume subcommand.
    const tierArgs = tierFlags(nativeFlags, serviceTierArgs);
    if (nativeFlags) codexArgs = 'exec ' + tierArgs.map(arg => shellQuote(arg)).join(' ') + codexArgs.slice(4);
    for (const arg of [...(nativeFlags ? [] : tierArgs), ...disable1mArgs, ...subSessionSizeArgs]) {
      codexArgs += ` ${shellQuote(arg)}`;
    }
    await log(`💰 Pricing tier: ${describePricingTier(codexPricingTier)}${subSessionSizeCapped ? ' — --sub-session-size capped to stay below the long-context price' : ''}`, { verbose: !subSessionSizeCapped });
    // Issue #2178: a hive-mind task must not remember anything a reviewer cannot see.
    const memoryDisableArgs = buildCodexMemoryDisableConfigArgs(isAgentMemoryDisabled(argv));
    for (const arg of [...memoryDisableArgs, ...buildCodexGeolocationConfigArgs(argv)]) {
      codexArgs += ` ${shellQuote(arg)}`;
    }
    // Issue #2236: no auxiliary model calls nobody in an autonomous run will read.
    // Compaction is deliberately untouched — `remote_compaction_v2` and
    // `compaction_image_budget` stay on, they are what makes long tasks survivable.
    // Issue #2406: native goals keep the complete-delivery objective; never part of the opt-out above.
    for (const arg of buildCodexEssentialFeatureConfigArgs()) {
      codexArgs += ` ${shellQuote(arg)}`;
    }
    const auxiliaryDisableArgs = buildCodexAuxiliaryDisableConfigArgs(isAuxiliaryModelCallsDisabled(argv));
    for (const arg of auxiliaryDisableArgs) {
      codexArgs += ` ${shellQuote(arg)}`;
    }
    // Issue #2190: never let this run sync the remote plugin catalog (Superpowers et al.)
    // into the global ~/.codex, whatever the operator's config.toml says.
    for (const arg of CODEX_REMOTE_PLUGIN_DISABLE_ARGS) {
      codexArgs += ` ${shellQuote(arg)}`;
    }
    // Issue #3785: with no selected plugins, the plugin loader stays off so a
    // model start cannot clone the curated marketplace into any CODEX_HOME,
    // and the hosted ChatGPT connectors MCP server is not attached.
    if (!(capabilityPreflight?.plugins?.length > 0)) {
      for (const arg of [...CODEX_PLUGIN_SYNC_DISABLE_ARGS, ...CODEX_HOSTED_APPS_DISABLE_ARGS]) codexArgs += ` ${shellQuote(arg)}`;
    }
    if (argv.verbose) {
      await log(`📍 Location sharing: ${buildCodexGeolocationConfigArgs(argv).length ? 'disabled (location fields redacted)' : 'enabled for this run'}`, { verbose: true });
      if (disable1mArgs.length) await log(`📊 Codex --disable-1m-context: ${disable1mArgs.join(' ')}`, { verbose: true });
      if (subSessionSizeArgs.length) await log(`📊 Codex --sub-session-size: ${subSessionSizeArgs.join(' ')}`, { verbose: true });
      if (memoryDisableArgs.length) await log(`🧠 Codex cross-task memory disabled: ${memoryDisableArgs.join(' ')} (issue #2178)`, { verbose: true });
      if (auxiliaryDisableArgs.length) await log(`🔕 Codex non-essential model calls disabled: ${auxiliaryDisableArgs.join(' ')} (issue #2236)`, { verbose: true });
    }
    // Issue #2130: re-export the Formal AI environment inside the shell script so a
    // stale `formal-ai with --global` block in the operator profile cannot override it.
    // Issue #2324: a pipe inside the quoted script makes command-stream take its
    // unowned Node pipeline path, so kill() cannot stop the actual shell. Redirect
    // the same prompt file instead, keeping the shell and its process group owned.
    const fullCommand = `(${buildFormalAiEnvExports(toolInvocation.env)}cd ${shellQuote(tempDir)} && ${toolInvocation.displayCommand} ${codexArgs} < ${shellQuote(promptFile)})`;
    const preparedResult = await logPreparedToolCommand({ argv, fullCommand, log, formatAligned });
    if (preparedResult) return preparedResult;
    let sessionId = argv.resume || null;
    try {
      await assertFormalAiCodexConfig({ toolInvocation, model: mappedModel, log }); // fail closed: never reach a vendor endpoint (#2146)
      let interactiveHandler = null;
      if (argv.interactiveMode && owner && repo && prNumber) {
        await log('🔌 Interactive mode: Creating handler for real-time PR comments', { verbose: true });
        interactiveHandler = createInteractiveHandler({
          owner,
          repo,
          prNumber,
          $,
          log,
          verbose: argv.verbose,
          // Issue #1843: upload & embed images by default; --no-interactive-image-upload opts out.
          imageUploadEnabled: argv['interactive-image-upload'] !== false,
        });
      } else if (argv.interactiveMode) {
        await log('⚠️ Interactive mode: Disabled - missing PR info (owner/repo/prNumber)', { verbose: true });
      }
      const progressMonitor = await initProgressMonitoring(argv, { owner, repo, prNumber, $, log });
      const since = Date.now();
      const routerGuardEnv = codexEnv;
      assertRouterTaskAuthentication({ tool: 'codex', cwd: tempDir, env: routerGuardEnv });
      const launch = $({
        cwd: tempDir,
        mirror: false,
        env: codexEnv,
      });
      // A login profile must not replace the Router environment after admission.
      execCommand = isRouterAuthGuardRequired(routerGuardEnv) ? launch`sh -c ${fullCommand}` : launch`sh -lc ${fullCommand}`;
      routerStream = streamWithRouterAuthenticationGuard({ command: execCommand, tool: 'codex', env: routerGuardEnv, cwd: tempDir, log, cancelCommand: abortCodexCommand });
      await log(`${formatAligned('📋', 'Command details:', '')}`);
      await log(formatAligned('📂', 'Working directory:', tempDir, 2));
      await log(formatAligned('🌿', 'Branch:', branchName, 2));
      await log(formatAligned('🤖', 'Model:', `Codex ${argv.model.toUpperCase()}`, 2));
      await log(formatAligned('🧠', 'Reasoning effort:', `${reasoningEffort ?? 'model default'} (${reasoningEffortSource})`, 2));
      if (argv.fork && forkedRepo) {
        await log(formatAligned('🍴', 'Fork:', forkedRepo, 2));
      }
      await log(`\n${formatAligned('▶️', 'Streaming output:', '')}\n`);
      let exitCode = 0;
      let signal = null;
      let stderrError = null;
      let limitReached = false;
      let limitResetTime = null;
      let limitTimezone = null; // Issue #3570: an epoch-derived reset is in UTC
      let lastMessage = '';
      let lastTextContent = ''; // Issue #1263: Track last text content for result summary
      let authError = false;
      let revoked = false;
      const filterDiagnostic = (text, source) =>
        filterAuthErrors(text, source, () => {
          revoked = true;
        });
      const baseBranchCommandIntervention = createPullRequestBaseBranchCommandIntervention({
        expectedBaseBranch,
        prNumber,
        log,
        toolLabel: 'Codex',
        stopSession: async () => {
          if (!execCommand?.kill) return false;
          execCommand.kill('SIGTERM');
          return true;
        },
      });
      const toolCallLoopGuard = createToolCallLoopGuard({ log, limit: resolveRepeatedToolCallLimit({ argv }), stopSession: async () => execCommand?.kill?.('SIGTERM') }); // Issue #2316; opt-in since #2395
      codexTurnGuard = createCodexTurnGuard({ limits: codexTurnLimits, counters: codexTurnGuardCounters, stopSession: async () => execCommand?.kill?.('SIGTERM'), log }); // Issue #4079
      codexTurnGuard.start();
      let codexJsonState = {
        sessionId: null,
        authError: false,
        resultSummary: '',
        tokenUsage: createCodexTokenUsage(mappedModel),
        eventCounts: {},
        itemTypeCounts: {},
        subAgentCalls: [],
        reasoningSummaries: [],
        commandExecutions: [],
        fileChanges: [],
        mcpToolCalls: [],
        webSearches: [],
        todoLists: [],
        itemErrors: [],
        turnFailures: [],
        streamErrors: [],
        pluginInstallRejections: [],
        observedUsageFieldSets: [],
        observedModelDiagnosticPaths: [],
        telemetryEventCounts: {},
        turnLifecycle: [],
      };
      // Issue #2119: a process chunk boundary can fall in the middle of an
      // NDJSON record. Parsing each raw chunk dropped both halves of a split
      // record (token usage, session id, auth errors). Buffer whole lines so
      // the line-oriented Codex parser never sees a partial record.
      const codexStdoutLines = createLineBuffer();
      const codexStderrLines = createLineBuffer();
      const codexStderrLog = createCodexStderrLog({ tracePath: codexTracePathFor(getLogFile()) }); // Issue #2293

      for await (const chunk of routerStream) {
        if (chunk.type === 'stdout') {
          const output = filterDiagnostic(codexStdoutLines.write(chunk.data.toString()), 'stdout');
          if (argv.verbose && output) await log(output, { stream: 'stdout' });
          if (output) lastMessage = output;
          await codexAttribution.observeText(output); // Issue #3279: before any commit the turn makes
          await toolCallLoopGuard.observeOutput(output);
          await codexTurnGuard.observeStdout(output);
          codexJsonState = parseCodexExecJsonOutput(output, codexJsonState, mappedModel, { source: 'stdout', onEvent: retryProgress.observe });
          await retryProgress.flushLog();
          await baseBranchCommandIntervention.handleCommandExecutions(codexJsonState.commandExecutions);
          if (interactiveHandler || progressMonitor) {
            for (const rawLine of output.split('\n')) {
              const line = rawLine.trim();
              if (!line) continue;
              try {
                const data = sanitizeObjectStrings(JSON.parse(line));
                // Issue #1968: skip bare `null`/primitive lines so the handlers
                // below never receive a non-object event (see parseCodexExecJsonOutput).
                if (data === null || typeof data !== 'object') continue;
                if (interactiveHandler) await interactiveHandler.processEvent(data);
                if (progressMonitor) await progressMonitor.processStreamEvent(data);
              } catch {
                // Ignore non-JSON lines
              }
            }
          }
          if (codexJsonState.sessionId && codexJsonState.sessionId !== sessionId) {
            sessionId = codexJsonState.sessionId;
            await log(`📌 Session ID: ${sessionId}`);
          }
          if (codexJsonState.resultSummary) {
            lastTextContent = codexJsonState.resultSummary;
          }

          if (codexJsonState.authError && !authError) {
            authError = true;
            await log('\n⚠️ Authentication error detected in Codex JSON stream (re-checked before the run stops, issue #4053)', { level: 'warning' });
          }
        }
        if (chunk.type === 'stderr') {
          const errorOutput = filterDiagnostic(codexStderrLines.write(chunk.data.toString()), 'stderr');
          if (argv.verbose) for (const line of codexStderrLog.write(errorOutput)) await log(line, { stream: 'stderr' });
          stderrError = findCodexStderrError(errorOutput, stderrError);
          await codexTurnGuard.observeStderr(errorOutput);
          // Issue #2136: stderr is telemetry/tracing text, not the codex protocol.
          codexJsonState = parseCodexExecJsonOutput(errorOutput, codexJsonState, mappedModel, { source: 'stderr' });
          await baseBranchCommandIntervention.handleCommandExecutions(codexJsonState.commandExecutions);
        } else if (chunk.type === 'exit') {
          ({ exitCode, signal } = normalizeCodexExit(chunk));
        }
      }
      if (argv.verbose) for (const line of codexStderrLog.end()) await log(line, { stream: 'stderr' });
      codexTurnGuard.end();
      const cgroupAfter = getCgroupMemory();
      await log(`📈 Codex cgroup memory after execution: ${JSON.stringify(cgroupAfter)}`, { verbose: true });
      // Release any line that was still being assembled when the stream ended.
      for (const [source, remaining] of [
        ['stdout', filterDiagnostic(codexStdoutLines.flush(), 'stdout')],
        ['stderr', filterDiagnostic(codexStderrLines.flush(), 'stderr')],
      ]) {
        if (!remaining.trim()) continue;
        if (source === 'stderr') stderrError = findCodexStderrError(remaining, stderrError);
        else await codexAttribution.observeText(remaining);
        codexJsonState = parseCodexExecJsonOutput(remaining, codexJsonState, mappedModel, { source, onEvent: retryProgress.observe });
        await retryProgress.flushLog();
        await baseBranchCommandIntervention.handleCommandExecutions(codexJsonState.commandExecutions);
      }
      if (codexJsonState.sessionId && codexJsonState.sessionId !== sessionId) {
        sessionId = codexJsonState.sessionId;
        await log(`📌 Session ID: ${sessionId}`);
      }
      if (codexJsonState.resultSummary) {
        lastTextContent = codexJsonState.resultSummary;
      }
      if (codexJsonState.authError && !authError) {
        authError = true;
        await log('\n⚠️ Authentication error detected in Codex JSON stream (re-checked before the run stops, issue #4053)', { level: 'warning' });
      }

      if (interactiveHandler) {
        await interactiveHandler.flush();
      }
      // Issue #2130: a failed run legitimately has no final message and no
      // turn.completed usage, so those outcomes must not be logged as warnings.
      const runFailed = codexRunAlreadyFailed({ state: codexJsonState, exitCode });
      const { lastMessage: lastMessageFromFile, readError: lastMessageReadError } = await readCodexLastMessage(lastMessageFile);
      const lastMessageOutcome = describeCodexLastMessageOutcome({ lastMessageFile, lastMessage: lastMessageFromFile, readError: lastMessageReadError, runFailed });
      await log(lastMessageOutcome.message, lastMessageOutcome.options);
      if (lastMessageFromFile) {
        await log(lastMessageFromFile, { verbose: true });
        lastTextContent = lastTextContent || lastMessageFromFile;
      }
      for (const line of buildCodexRunDiagnostics({ state: codexJsonState, exitCode, mappedModel })) {
        await log(line.message, line.options);
      }
      const baseBranchIntervention = baseBranchCommandIntervention.getIntervention();
      if (baseBranchIntervention) {
        if ((sessionId || argv.resume) && baseBranchInterventionResumeCount < 1) {
          argv.resume = sessionId || argv.resume;
          baseBranchInterventionPrompt = baseBranchIntervention.message;
          baseBranchInterventionResumeCount++;
          await log('\n🔄 Resuming Codex with requested base-branch correction prompt...');
          return await executeWithRetry();
        }
        return {
          success: false,
          sessionId,
          limitReached,
          limitResetTime,
          codexJsonDetails: codexJsonState,
          errorInfo: {
            message: baseBranchIntervention.message,
            violation: baseBranchIntervention.violation,
          },
          result: baseBranchIntervention.message,
          resultSummary: lastTextContent || null,
        };
      }

      await collectCodexBoundaries(codexJsonState.tokenUsage, { codexHome: codexEnv.CODEX_HOME, threadId: sessionId, since });
      const firstActualModelId = mappedModel;
      const pricingInfo = firstActualModelId ? await calculatePricing(firstActualModelId, codexJsonState.tokenUsage.stepCount > 0 ? codexJsonState.tokenUsage : null) : null;
      if (pricingInfo?.totalCostUSD !== null && pricingInfo?.totalCostUSD !== undefined) {
        await log(formatCost(pricingInfo.totalCostUSD, null, pricingInfo));
        if (pricingInfo.usesLongContextPricing) {
          await log(`   Long-context pricing applied because peak prompt exceeded ${pricingInfo.longContextThreshold.toLocaleString()} input tokens`, { verbose: true });
        }
      } else if (pricingInfo?.error) {
        await log(`⚠️ Codex public pricing estimate unavailable: ${pricingInfo.error}`, { level: 'warning', verbose: true });
      }
      const resultModelUsage = pricingInfo?.tokenUsage ? buildCodexResultModelUsage(firstActualModelId, pricingInfo.tokenUsage, pricingInfo) : null;
      // Every exit from this run reports the same accounting fields; only the
      // outcome-specific ones differ. `lastTextContent` is the result summary
      // captured from the JSON output stream (issue #1263).
      const buildRunResult = outcome => ({
        sessionId,
        exitCode,
        signal,
        limitReached,
        limitResetTime,
        limitTimezone,
        pricingInfo,
        publicPricingEstimate: pricingInfo?.totalCostUSD ?? null,
        resultModelUsage,
        subAgentCalls: codexJsonState.subAgentCalls.length > 0 ? codexJsonState.subAgentCalls : null,
        codexJsonDetails: codexJsonState,
        resultSummary: lastTextContent || null,
        ...outcome,
      });
      if (revoked && (exitCode !== 0 || authError || codexJsonState.turnFailures.length)) await failRevokedLogin(log);
      if (authError) {
        // Issue #4053: a 401 can be a short provider incident; retry (session kept) before giving up.
        const authText = [...codexJsonState.turnFailures, ...codexJsonState.streamErrors].map(entry => entry.message).find(text => /401|unauthorized/i.test(text)) || '401 Unauthorized';
        const authRetry = await authFailureRetry.retryOrConfirm(buildAuthFailureClaim({ tool: 'codex', message: authText, label: 'Codex authentication failed (401 Unauthorized)', apiErrorStatus: 401 }), { sessionId, argv, waitForRetryDelay });
        if (authRetry.retry) return await executeWithRetry();
        await log('\n❌ Codex authentication error persisted. This error cannot be resolved by retrying.', { level: 'error' });
        for (const line of codexAuthRemedyLines) await log(line, { level: 'error' });
        await logCodexResourceSnapshot({ getResourceSnapshot, log });
        // Throw an error to stop retries and propagate the auth failure
        const error = new Error(`Codex authentication failed - 401 Unauthorized.${codexAuthRemedyLines.map(line => ` ${line.replace(/^\s*💡\s*/, '')}`).join('')}`);
        error.isAuthError = true;
        throw error;
      }
      const continuation = decideCodexContinuation({ stopReason: codexTurnGuard.getStopReason(), state: codexJsonState, sessionId: sessionId || argv.resume, counters: codexTurnGuardCounters, limits: codexTurnLimits }); // Issue #4079
      if (continuation) await log(continuation.message, { level: continuation.resume ? 'info' : 'warning' });
      if (continuation?.resume) {
        argv.resume = sessionId || argv.resume;
        codexContinuationPrompt = continuation.prompt;
        return await executeWithRetry();
      }
      const codexErrorSummary = classifyFormalAiCodexFailure({ model: argv.model, errorSummary: getCodexErrorEventSummary(codexJsonState) });
      if (codexErrorSummary.ignoredEvents.length > 0) {
        const ignoredMessages = [...new Set(codexErrorSummary.ignoredEvents.map(event => event.message))].join('; ');
        await log(`⚠️ Ignoring non-fatal Codex error event(s): ${ignoredMessages}`, { level: 'warning', verbose: true });
        // Issue #1955: trace why each stray error event was treated as non-fatal so a
        // future regression (e.g. a real error wrongly suppressed) is diagnosable from
        // the verbose log without re-deriving the turn.completed/turn.failed state.
        for (const ignored of codexErrorSummary.ignoredEvents) {
          await log(`   ↳ [${ignored.type}] "${ignored.message}" — ${ignored.reason}`, { verbose: true });
        }
      }
      if (codexErrorSummary.hasError) {
        const limitSource = findCodexUsageLimitMessage(codexErrorSummary, detectUsageLimit) || codexErrorSummary.message || lastMessage;
        const limitInfo = detectUsageLimit(limitSource);
        const retryableError = classifyRetryableError(limitSource);
        if (limitInfo.isUsageLimit) {
          // Issue #1869: Trace the raw limit text and what we parsed out of it so
          // a mis-parsed reset (e.g. a weekly reset read as a 5-hour reset) can be
          // diagnosed from the log without guessing at the original message.
          await log(`🔍 Codex usage limit detected. Raw message: ${JSON.stringify(limitSource)}`, { verbose: true });
          await log(`🔍 Parsed reset time: ${JSON.stringify(limitInfo.resetTime)}, timezone: ${JSON.stringify(limitInfo.timezone)}`, { verbose: true });
          limitReached = true;
          [limitResetTime, limitTimezone] = [limitInfo.resetTime, limitInfo.timezone];
          // Issue #942: build proper solve resume command (preserves tool/model/dir).
          const solveResumeCmd = __codexBuildSolveResumeCmd(argv, sessionId, tempDir);
          const messageLines = formatUsageLimitMessage({
            tool: 'OpenAI Codex',
            resetTime: limitInfo.resetTime,
            sessionId,
            solveResumeCommand: solveResumeCmd,
          });

          for (const line of messageLines) {
            await log(line, { level: 'warning' });
          }
        } else if (retryableError.isRetryable) {
          if (await retryTransientFailure(retryableError, sessionId)) return await executeWithRetry();
        } else {
          await log(`\n\n❌ Codex emitted error event: ${codexErrorSummary.message}`, { level: 'error' });
          await log(`   Error events: item=${codexErrorSummary.counts.item}, turn=${codexErrorSummary.counts.turn}, stream=${codexErrorSummary.counts.stream}`, { level: 'error' });
        }
        await logCodexResourceSnapshot({ getResourceSnapshot, log });
        return buildRunResult({ success: false, errorInfo: codexErrorSummary, result: codexErrorSummary.message });
      }
      if (exitCode !== 0) {
        // A killed process cannot report a provider limit; its last stdout may
        // contain a build log replaying an earlier network/usage error.
        const failureSource = signal ? '' : stderrError || lastMessage;
        const retryableError = classifyRetryableError(failureSource);
        if (retryableError.isRetryable) {
          if (await retryTransientFailure(retryableError, sessionId)) return await executeWithRetry();
        }
        // Check for usage limit errors first (more specific); issue #3570: the rollout is cross-checked too.
        const limitInfo = await resolveCodexExitUsageLimit({ failureSource, signal, exitCode, threadId: sessionId, codexHome: codexEnv.CODEX_HOME, buildResumeCommand: () => __codexBuildSolveResumeCmd(argv, sessionId, tempDir), log });
        if (limitInfo.isUsageLimit) {
          [limitReached, limitResetTime, limitTimezone] = [true, limitInfo.resetTime, limitInfo.timezone];
        } else if (exitCode === 130) {
          await log('\n\n⚠️ Codex command interrupted (CTRL+C)');
        } else {
          await log(`\n\n❌ Codex command failed with exit code ${exitCode}`, { level: 'error' });
        }
        await logCodexResourceSnapshot({ getResourceSnapshot, log });
        const errorInfo = buildCodexProcessFailure({ exitCode, signal, stderrError, before: cgroupBefore, after: cgroupAfter });
        await log(`❌ ${errorInfo.message}`, { level: 'error' });
        return buildRunResult({ success: false, errorInfo, result: errorInfo.message });
      }
      // Issue #2102: a rejected `request_plugin_install` means codex asked for a
      // capability the preflight did not provision, and under `codex exec` that
      // request can never succeed — so a run that produced nothing is blocked,
      // not finished. Reporting it as a named failure (instead of an empty
      // success) is what makes the missing requirement visible.
      const pluginProvisioning = getCodexPluginProvisioningHealth(codexJsonState, { capabilityPreflight });
      await reportCodexPluginProvisioning({ pluginProvisioning, log });
      if (!pluginProvisioning.healthy) {
        if (sessionId && !argv.resume) argv.resume = sessionId;

        return buildRunResult({ success: false, errorInfo: getCodexErrorEventSummary(codexJsonState), pluginProvisioning, result: [pluginProvisioning.message, ...pluginProvisioning.guidance].join(' ') });
      }
      // Issue #1990: exit code 0 and the absence of a fatal codex error event are
      // necessary but NOT sufficient for success. Verify the run actually
      // completed its turn before declaring success. A broken-but-exit-0 run (the
      // codex process cut off mid-turn by disk exhaustion / OOM) previously
      // reported SUCCESS, which under docker isolation also discarded the
      // container filesystem needed to inspect and retry the failure (#1990).
      const completionHealth = getCodexCompletionHealth(codexJsonState, { lastMessage });
      if (!completionHealth.healthy) {
        await reportCodexCompletionFailure({ completionHealth, log, getResourceSnapshot });
        // Issue #1990: preserve the codex session so an outer full restart can
        // resume with context (mirrors the transient-error retry above and the
        // `--tool claude` behavior). We do NOT inline-retry within the same broken
        // container — the run is registered as a failure so the session and (under
        // docker isolation) the container filesystem are preserved for a clean
        // restart at the orchestration level.
        if (sessionId && !argv.resume) argv.resume = sessionId;
        return buildRunResult({ success: false, errorInfo: getCodexErrorEventSummary(codexJsonState), completionHealth, pluginProvisioning, incompleteSession: completionHealth.incompleteSession, diskPressureDetected: completionHealth.diskPressureDetected, result: completionHealth.reasons.join(' ') });
      }
      await log('\n\n✅ Codex command completed');

      // Issue #1263: Log if result summary was captured
      if (lastTextContent) {
        await log('📝 Captured result summary from Codex output', { verbose: true });
      } else {
        await log('⚠️ No result summary captured from Codex output or last-message file', { level: 'warning', verbose: true });
      }
      return buildRunResult({ success: true, pluginProvisioning });
    } catch (error) {
      codexTurnGuard?.end();
      const routerError = (await routerStream?.close({ cancel: true })) || resolveRouterAuthenticationError(error, { tool: 'codex', env: codexEnv, cwd: tempDir });
      if (routerError) return { success: false, sessionId, routerAuthViolation: routerError.routerAuthViolation, errorInfo: { hasError: true, message: routerError.message }, result: routerError.message };
      // Don't report auth errors to Sentry as they are user configuration issues
      if (!error.isAuthError) {
        reportError(error, {
          context: 'execute_codex',
          command: params.command,
          codexPath: params.codexPath,
          operation: 'run_codex_command',
        });
      }
      const retryableException = classifyRetryableError(error);
      if (!error.isAuthError && retryableException.isRetryable && (await retryTransientFailure(retryableException, sessionId))) return await executeWithRetry();
      await log(`\n\n❌ Error executing Codex command: ${error.message}`, { level: 'error' });
      // Re-throw auth errors to stop any outer retry loops
      if (error.isAuthError) {
        throw error;
      }
      return {
        success: false,
        sessionId,
        limitReached: false,
        limitResetTime: null,
        pricingInfo: null,
        publicPricingEstimate: null,
        errorInfo: { hasError: true, message: error.message, events: [{ type: 'exception', message: error.message }], counts: { item: 0, turn: 0, stream: 0 } },
        result: error.message,
        resultSummary: null, // Issue #1263: No result summary available on error
      };
    } finally {
      await log(`🧹 Removing temporary Codex prompt file: ${promptFile}`, { verbose: true });
      await fs.rm(promptFile, { force: true }).catch(() => {});
      await log(`🧹 Removing temporary Codex last-message file: ${lastMessageFile}`, { verbose: true });
      await fs.rm(lastMessageFile, { force: true }).catch(() => {});
    }
  };

  // Start the execution with retry logic; attribution is finalized on every path (issue #3279)
  return await executeWithRetry().finally(() => codexAttribution.finalize({ branchName }));
};
export const checkForUncommittedChanges = async (tempDir, owner, repo, branchName, $, log, autoCommit = false, autoRestartEnabled = true) => {
  // Similar to Claude and OpenCode version, check for uncommitted changes
  await log('\n🔍 Checking for uncommitted changes...');
  // Issue #2119: keep AI tool scratch state out of this check and of `git add -A`.
  await ensureAiToolScratchIgnored(tempDir, log);
  try {
    const gitStatusResult = await $({ cwd: tempDir })`git status --porcelain 2>&1`;
    if (gitStatusResult.code === 0) {
      const statusOutput = filterAiToolScratchFromStatus(gitStatusResult.stdout.toString().trim());
      if (statusOutput) {
        await log('📝 Found uncommitted changes');
        await log('Changes:');
        for (const line of statusOutput.split('\n')) {
          await log(`   ${line}`);
        }
        if (autoCommit) {
          await log('💾 Auto-committing changes (--auto-commit-uncommitted-changes is enabled)...');

          const addResult = await $({ cwd: tempDir })`git add -A`;
          if (addResult.code === 0) {
            const commitMessage = 'Auto-commit: Changes made by Codex during problem-solving session';
            const commitResult = await $({ cwd: tempDir })`git commit -m ${commitMessage}`;
            if (commitResult.code === 0) {
              await log('✅ Changes committed successfully');
              const pushResult = await $({ cwd: tempDir })`git push origin ${branchName} 2>&1`;
              if (pushResult.code === 0) {
                await log('✅ Changes pushed successfully');
              } else {
                await log(`⚠️ Warning: Could not push changes: ${commandOutput(pushResult)}`, {
                  level: 'warning',
                });
              }
            } else {
              await log(`⚠️ Warning: Could not commit changes: ${commitResult.stderr?.toString().trim()}`, {
                level: 'warning',
              });
            }
          } else {
            await log(`⚠️ Warning: Could not stage changes: ${addResult.stderr?.toString().trim()}`, {
              level: 'warning',
            });
          }
          return false;
        } else if (autoRestartEnabled) {
          await log('');
          await log('⚠️  IMPORTANT: Uncommitted changes detected!');
          await log('   Codex made changes that were not committed.');
          await log('');
          await log('🔄 AUTO-RESTART: Restarting Codex to handle uncommitted changes...');
          await log('   Codex will review the changes and decide what to commit.');
          await log('');
          return true;
        } else {
          await log('');
          await log('⚠️  Uncommitted changes detected but auto-restart is disabled.');
          await log('   Use --auto-restart-on-uncommitted-changes to enable or commit manually.');
          await log('');
          return false;
        }
      } else {
        await log('✅ No uncommitted changes found');
        return false;
      }
    } else {
      await log(`⚠️ Warning: Could not check git status: ${gitStatusResult.stderr?.toString().trim()}`, {
        level: 'warning',
      });
      return false;
    }
  } catch (gitError) {
    reportError(gitError, {
      context: 'check_uncommitted_changes_codex',
      tempDir,
      operation: 'git_status_check',
    });
    await log(`⚠️ Warning: Error checking for uncommitted changes: ${gitError.message}`, { level: 'warning' });
    return false;
  }
};
// Export all functions as default object too
export default {
  validateCodexConnection,
  handleCodexRuntimeSwitch,
  checkPlaywrightMcpAvailability,
  executeCodex,
  executeCodexCommand,
  resolveCodexReasoningEffort,
  checkForUncommittedChanges,
};
