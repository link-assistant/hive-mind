#!/usr/bin/env node
import { claimClaudeId, recordAgentId } from '../../../recovery/identity.mjs';
import { withTaskMemory } from '../../prompts/task-memory.mjs';
import { claudeThinkingLabel, recordThinking } from '../effective-thinking.mjs';
import { runAutonomousTask } from '../../cli/tasks/autonomous-task.mjs';
import { buildGeolocationEnv, withGeolocationPolicy } from '../../prompts/geolocation-policy.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const fs = (await use('fs')).promises;
const path = (await use('path')).default;
import { isENOSPC, buildToolErrorMessage } from '../../../lib.mjs';
import { reportError } from '../../telemetry/sentry.mjs';
import { timeouts, retryLimits, claudeCode, getClaudeEnv, getMaxOutputTokensForModel } from '../../config/config.mjs';
import { detectUsageLimit, formatUsageLimitMessage, isUsageLimitError } from '../../limits/usage-limit.mjs';
import { createClaudeUsageLimitEvidence, hasClaudeResumeState } from '../claude/runtime/usage-limit-sources.mjs'; // Issue #3570
import { detectSubscriptionError, formatSubscriptionDetectionLine, SUBSCRIPTION_ERROR_KINDS } from '../../limits/subscription-error.mjs'; // Issue #2161
import { createAuthFailureRetry, preferClaudeAccessError, resolveClaudeFailureEvidence } from '../claude/runtime/access-error.mjs'; // Issue #4053: auth re-check
import { createInteractiveHandler } from '../../github/comments/interactive-mode.mjs';
import { setupBidirectionalHandler, finalizeBidirectionalHandler, validateBidirectionalModeConfig, attachStreamingInput } from '../../github/comments/bidirectional-interactive.mjs';
import { initProgressMonitoring } from '../../github/solve/progress-monitoring.mjs';
import { sanitizeObjectStrings } from '../../logging/sanitize/unicode-sanitization.mjs';
import { createSubAgentCallEntry, accumulateSubAgentUsage, displaySessionTokenUsage } from '../claude/runtime/budget-stats.mjs';
import { buildClaudeResumeCommand, buildClaudeAutonomousResumeCommand, startClaudeNativeCommand } from '../claude/runtime/command-builder.mjs';
import { beginAnthropicCostScope, seedCumulativeAnthropicCost, addAnthropicRunCost, captureAnthropicResultCost } from '../claude/pricing/cost-accumulator.mjs'; // Issues #1886, #2056, #2119
import { buildSolveResumeCommand, resumeTarget } from '../../cli/solve/resume-command.mjs'; // Issue #942
import { postTrackedComment } from '../../github/comments/tool-comments.mjs'; // Issue #1625
import { buildSessionForceKilledComment } from '../../sessions/force-killed-comment.mjs'; // Issue #1510/#2492
import { handleClaudeRuntimeSwitch } from '../claude/runtime/runtime-switch.mjs'; // see issue #1141
import { CLAUDE_MODELS as availableModels, mapClaudeSubAgentModelToEnvValue } from '../../../models/index.mjs'; // Issue #1221, #1978
import { applyServedModelPricing } from '../../formal-ai/pricing.mjs'; // Issue #2119, #3279
import { createToolAttribution } from '../../formal-ai/attribution.mjs'; // Issue #3279
import { isPrepareOnly, logPreparedToolCommand, resolveFormalAiToolExecution } from '../../formal-ai/index.mjs';
import { assertAdmittedClaudeAuth } from '../claude/canonical-auth.mjs';
import { ensureClaudeAuthAuthority } from '../claude/auth/authority.mjs'; // Issue #3785: direct runs adopt the shared credential authority (and a newer conventional login) and refresh under the same locks as Docker tasks
import { shellQuote } from '../../runtime/shell-command.mjs';
import { buildMcpConfigWithoutPlaywright, ensureClaudePlaywrightMcpServer } from '../../playwright/mcp.mjs';
import { resolveClaudeSessionToolFlags } from '../../prompts/useless-tools.mjs';
import { resolveRepositoryClaudePluginArgs } from '../claude/repository-config.mjs';
import { ensureClaudeQuietConfig } from '../claude/quiet-config.mjs';
import { fetchModelInfo } from '../../models/info.mjs';
import { classifyRetryableError, createTransientRetryBudget, describeClassificationEvidence, logExecutionContext, prepareRetryAfterError, waitWithCountdown } from './runtime/retry.mjs';
import { createRetryProgressObserver } from './runtime/retry-progress.mjs';
import { resolveSubSessionSize } from '../../cli/tasks/sub-session-size.mjs'; // Issue #1706
import { capSubSessionSizeToShortContext, describePricingTier, resolveClaudeModelForContext, resolvePricingTier } from '../../models/pricing-tier.mjs'; // Issue #2771
import { withAgentsMdAsClaudeMd } from '../agents-md-claude-support.mjs';
import { deployHandoffSkill } from '../../prompts/handoff-skill.mjs'; // Issue #1877
import { deployPlaywrightSkill } from '../../playwright/skill.mjs'; // Issue #2190
import { assertRouterTaskAuthentication } from '../../router/auth-guard.mjs'; // Issue #2190
import { resolveRouterAuthenticationError, streamWithRouterAuthenticationGuard } from '../../router/command-stream.mjs';
import { createThinkingBlockRecovery } from '../claude/runtime/thinking-block-recovery.mjs'; // Issue #1834 (PR #1835 feedback)
import { buildMissingClaudeResultMessage, collectClaudeStreamEventFacts, describeBenignFinalToolResult, describeFinalToolResultFailure, formatFinalToolResultOutput, getClaudeApiErrorMetadata, getClaudeMessageContent, shouldFailClaudeStreamWithoutResult, updateTerminalToolResult } from '../claude/runtime/stream-events.mjs';
import { assessClaudeTurnCompletion, buildIncompleteTurnContinuationPrompt, createClaudePrintTurnTracker } from '../claude/runtime/print-turn.mjs'; // Issue #2301
import { interpretClaudeExitCode, isProcessGroupAlive, describeExitCode } from '../claude/runtime/process-exit.mjs'; // Issue #3015; #4077 names the signal in the fallback
import { createClaudeResultCloseController } from '../claude/runtime/result-close.mjs'; // Issue #3015
import { createRepeatedToolCallBreaker, explainFailureWithToolHistory, publishRepeatedToolCallVerdict, resolveRepeatedToolCallLimit } from '../repeated-tool-call-breaker.mjs'; // Issue #2247 (H4/H10), #2316, #2395
import { formatNumber, mapModelToId, checkModelVisionCapability, resolveClaudeModelForExecution } from '../claude/runtime/model-utils.mjs';
import { renameLogToSessionId } from '../../sessions/log-rename.mjs'; // Issue #2160
import { showAdapterResume } from '../claude/runtime/resume-output.mjs';
import { stringifyErrorValue, isSourceFragmentErrorText } from '../../runtime/errors/error-text.mjs'; // Issue #2141; #4077
import { createPullRequestBaseBranchCommandIntervention } from '../../github/pulls/pr-base-command-intervention.mjs';
import { getClaudeVersion, resolveThinkingSettings, setClaudeVersion, validateClaudeConnection } from '../claude/runtime/connection.mjs';
import { extractClaudeEventModelIds, getLatestObservedModelFor, recordObservedModel, resetObservedModels } from '../../models/observed-models.mjs'; // Issue #2840
export { availableModels, fetchModelInfo }; // Re-export for backward compatibility
export { formatNumber, mapModelToId, checkModelVisionCapability };
export { getClaudeVersion, resolveThinkingSettings, setClaudeVersion, validateClaudeConnection };
export { handleClaudeRuntimeSwitch };
export const checkPlaywrightMcpAvailability = ensureClaudePlaywrightMcpServer;
export const executeClaude = async params => {
  const { issueUrl, issueNumber, prNumber, prUrl, branchName, tempDir, workspaceTmpDir, isContinueMode, mergeStateStatus, forkedRepo, feedbackLines, cloneStatusLines, forkActionsUrl, owner, repo, argv, log, setLogFile, getLogFile, formatAligned, getResourceSnapshot, claudePath, $ } = params;
  // Issue #2056: reset fresh sessions while retaining issue #1886's true-resume accumulation.
  beginAnthropicCostScope({ resume: argv.resume, previousAnthropicCost: argv.previousAnthropicCost });
  if (argv.promptSubagentsViaAgentCommander) {
    try {
      await $`which start-agent`;
      argv.agentCommanderInstalled = true;
    } catch {
      argv.agentCommanderInstalled = false;
      await log('⚠️  agent-commander not installed; prompt guidance will be skipped (npm i -g @link-assistant/agent-commander)');
    }
  }
  const { buildUserPrompt, buildSystemPrompt } = await import('../../prompts/claude.mjs');
  const mappedModel = mapModelToId(argv.model);
  const modelSupportsVision = await checkModelVisionCapability(mappedModel);
  if (argv.verbose) await log(`👁️  Model vision capability: ${modelSupportsVision ? 'supported' : 'not supported'}`, { verbose: true });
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
    claudeVersion: getClaudeVersion(),
  });
  const systemPrompt = buildSystemPrompt({
    owner,
    repo,
    issueNumber,
    issueUrl,
    prNumber,
    prUrl,
    branchName,
    tempDir,
    workspaceTmpDir,
    isContinueMode,
    forkedRepo,
    argv,
    modelSupportsVision,
  });
  if (argv.verbose) {
    await log('\n📝 Final prompt structure:', { verbose: true });
    await log(`   Characters: ${prompt.length}`, { verbose: true });
    await log(`   System prompt characters: ${systemPrompt.length}`, { verbose: true });
    if (feedbackLines && feedbackLines.length > 0) {
      await log('   Feedback info: Included', { verbose: true });
    }
    // The full prompts are logged where they are sent (logFinalPrompts in executeClaudeCommand), dry runs included.
  }
  // Issue #1877: deploy the experimental HANDOFF.md Agent Skill so Claude loads
  // it natively from .claude/skills/handoff/SKILL.md (no-op unless --use-handoff).
  await deployHandoffSkill({ tempDir, argv, log, $ });
  // Issue #2190: optional Playwright CLI skill (default is Playwright MCP only).
  await deployPlaywrightSkill({ tempDir, argv, log, $ });
  return await withAgentsMdAsClaudeMd({ tempDir, branchName, argv, prompt, fs, path, $, log, formatAligned }, () =>
    executeClaudeCommand({
      tempDir,
      branchName,
      prompt,
      systemPrompt,
      argv,
      log,
      setLogFile,
      getLogFile,
      formatAligned,
      getResourceSnapshot,
      forkedRepo,
      feedbackLines,
      claudePath,
      $,
      owner,
      repo,
      prNumber,
      prUrl, // Issue #3279: Formal-AI-Pull-Request trailer
      // Issue #1708: forwarded so the bidirectional handler can poll
      // issue title/body changes and uncommitted changes during the session.
      issueNumber,
    })
  );
};
import { calculateModelCost } from '../claude/runtime/cost.mjs';
export { calculateModelCost };
import { calculateSessionTokens } from '../claude/runtime/session-tokens.mjs';
export { calculateSessionTokens };
import { isStderrError, createClaudeStderrObserver } from '../claude/runtime/stderr.mjs';
import { checkForUncommittedChanges } from '../claude/runtime/uncommitted-changes.mjs';
import { logFinalPrompts } from '../../logging/prompt-log.mjs'; // PR #4083 feedback: full final prompts in every log
export { checkForUncommittedChanges };
export { isStderrError };
export const executeClaudeCommand = async params => runAutonomousTask('claude', params, runTask);

const runTask = async (params, taskEnv) => {
  const {
    tempDir,
    branchName,
    prompt,
    systemPrompt: originalSystemPrompt,
    argv,
    log,
    setLogFile,
    getLogFile,
    formatAligned,
    getResourceSnapshot,
    forkedRepo,
    feedbackLines,
    claudePath,
    waitForRetryDelay = waitWithCountdown,
    $, // Add command-stream $ to params
    owner,
    repo,
    prNumber,
    // Issue #1708: enables status streaming (CI/uncommitted/PR-metadata)
    // and issue body/title polling in setupBidirectionalHandler.
    issueNumber,
  } = params;
  const systemPrompt = withTaskMemory(withGeolocationPolicy(originalSystemPrompt, argv));
  const claudeAttribution = await createToolAttribution({ tool: 'claude', argv, repositoryPath: tempDir, issueNumber, prNumber, prUrl: params.prUrl, log, createAttributionSession: params.createAttributionSession }); // Issue #3279: `--tool agent`'s attribution, fed from stream-json
  let claudeBaseUrl = null; // Issue #3279: the endpoint Claude Code was pointed at, for pricing the served model
  const expectedBaseBranch = String(argv?.baseBranch || '').trim();
  await validateBidirectionalModeConfig(argv, log);
  // Issue #2840: model IDs reported by this session's stream, kept even if it never reaches a result.
  resetObservedModels();
  let retryCount = 0;
  // Bound each continuous outage; provider progress starts a fresh retry window (#3831).
  const transientRetryBudget = createTransientRetryBudget();
  const authFailureRetry = createAuthFailureRetry({ tool: 'claude', budget: transientRetryBudget, log }); // Issue #4053: re-check unconfirmed auth failures
  const retryProgress = createRetryProgressObserver({
    tool: 'claude',
    budget: transientRetryBudget,
    argv,
    onRecovery: () => {
      retryCount = 0;
    },
    log,
  });
  let baseBranchInterventionPrompt = null;
  let baseBranchInterventionResumeCount = 0;
  let incompleteTurnRecoveryAttempts = 0;
  let incompleteTurnPrompt = null;
  // Issue #1834: resume before a fresh restart; preserve recovery caps across retries.
  const tryThinkingBlockRecovery = createThinkingBlockRecovery({ argv, tempDir, branchName, $, log });
  const temporaryMcpFiles = new Set();
  const cleanupMcpFiles = async () => {
    for (const file of temporaryMcpFiles) {
      try {
        await fs.rm(file, { force: true });
      } catch {
        await log('⚠️ Claude temporary MCP configuration cleanup failed. Check the temporary directory.', { level: 'warning' });
      }
    }
  };
  const executeWithRetry = async () => {
    const promptForAttempt = [prompt, baseBranchInterventionPrompt, incompleteTurnPrompt].filter(Boolean).join('\n\n');
    if (retryCount === 0) {
      await log(`\n${formatAligned('🤖', 'Executing Claude:', argv.model.toUpperCase())}`);
    } else {
      await log(`\n${formatAligned('🔄', 'Retry attempt:', `${retryCount} (${transientRetryBudget.describeProgress()})`)}`);
    }
    if (argv.verbose) {
      // Issue #1949: logExecutionContext shows the requested alias with its resolved
      // full ID (e.g. "opus (claude-opus-4-8)"). The old `argv.model === 'opus' ?
      // 'opus' : 'sonnet'` heuristic mislabelled every non-"opus" alias as "sonnet".
      await logExecutionContext({ log, model: argv.model, tool: 'claude', tempDir, branchName, promptLength: promptForAttempt.length, systemPromptLength: systemPrompt.length, feedbackLines });
    }
    const resourcesBefore = await getResourceSnapshot();
    await log('📈 System resources before execution:', { verbose: true });
    await log(`   Memory: ${resourcesBefore.memory.split('\n')[1]}`, { verbose: true });
    await log(`   Load: ${resourcesBefore.load}`, { verbose: true });
    let commandFailed = false;
    let sessionId = null;
    let limitReached = false;
    let limitResetTime = null;
    let limitTimezone = null;
    let messageCount = 0;
    let toolUseCount = 0;
    let lastMessage = '',
      assistantProgress = '';
    const usageLimitEvidence = createClaudeUsageLimitEvidence(); // Issue #3570: transcript, rate_limit_event and debug 429 headers, cross-checked on failure
    let isOverloadError = false;
    let is503Error = false;
    let isInternalServerError = false;
    let isRequestTimeout = false;
    let isRateLimitError = false; // Issue #1924: server-side 429 temporary rate limiting
    // Issue #2161: account/subscription-level block (e.g. oauth_org_not_allowed).
    // Terminal — never retried, never model-switched; carried out to the caller
    // so /solve can stop with a specific diagnosis instead of a generic failure.
    let subscriptionError = null;
    let apiMarkedNotRetryable = false;
    let resultNumTurns = 0;
    let stderrErrors = [];
    let resultSuccessReceived = false;
    let anthropicTotalCostUSD = null;
    // Issue #1886: a usage-limit hit ends as is_error (no success result). Keep
    // the latest cost from ANY result event as a fallback for the failure path.
    let anthropicCostFromAnyResult = null;
    let errorDuringExecution = false;
    let resultSummary = null;
    let resultModelUsage = null;
    let lastToolResultError = null;
    // Issue #2263: the provider can emit a top-level success envelope even
    // when the last command (the solution's verification) failed. Track the
    // last tool outcome separately so later successful commands clear earlier
    // exploratory failures, while a terminal failure vetoes success.
    let terminalToolResult = updateTerminalToolResult(null, null);
    // Issue #2160: an in-session tool failure the AI handles itself (a blocked command, its own
    // Bash timeout, a bare non-zero exit status). Kept apart from lastToolResultError so it is not
    // reported as the session error, but still available as the last-resort detail for a
    // truncated stream that has nothing better to point at (issue #2023).
    let lastBenignToolResultError = null;
    // Issue #2247 (H4): set when the same failing tool call has repeated often
    // enough to be a loop. Applied after the stream ends so it is the reported
    // reason even if the provider's own error (`Prompt is too long`) arrives
    // later, which is exactly what hid the loop in the Kotlin run.
    let repeatedToolCallFailure = null;
    // Issue #2395: opt-in (--detect-repeated-tool-calls). Disabled, it still counts failures for the report below.
    const repeatedToolCallBreaker = createRepeatedToolCallBreaker({ limit: resolveRepeatedToolCallLimit({ argv }) });
    // Issue #1590: Track sub-agent calls (Agent tool invocations) for per-call stats
    const subAgentCalls = [];
    // Issue #1590: Map tool_use_id -> subAgentCalls index for accumulating per-call usage from parent_tool_use_id events
    const subAgentCallsByToolUseId = new Map();
    // Issue #1491: Track token usage from stream JSON events for independent calculation
    const streamTokenUsage = {
      inputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      eventCount: 0,
    };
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
    const bidirectionalHandler = await setupBidirectionalHandler({ argv, owner, repo, prNumber, issueNumber, tempDir, $, log });
    const progressMonitor = await initProgressMonitoring(argv, { owner, repo, prNumber, $, log }); // works with or without --interactive-mode
    let execCommand;
    let routerStream;
    let routerGuardEnv = process.env;
    let startupTimeoutId = null;
    let activityTimeoutId = null;
    let resultClose;
    const clearAttemptTimeouts = () => {
      if (startupTimeoutId) clearTimeout(startupTimeoutId);
      if (activityTimeoutId) clearTimeout(activityTimeoutId);
      startupTimeoutId = activityTimeoutId = null;
      resultClose?.stop();
    };
    const useRouter = argv.useRouter === true || /^(1|true|yes|on)$/i.test(String(process.env.HIVE_MIND_USE_ROUTER || ''));
    // Issue #2771: cheapest pricing tier by default — standard speed, short context and a plain
    // model name; `[1m]` is only passed where Claude Code needs it for a long-context run.
    const claudePricingTier = resolvePricingTier({ tool: 'claude', model: argv.model, modelId: mapModelToId(argv.model), disable1mContext: argv.disable1mContext, subSessionSize: argv.subSessionSize, speed: argv.speed });
    const claudeContextModel = resolveClaudeModelForContext(argv.model, { longContext: claudePricingTier.longContext, mapModelToId });
    const mappedModel = await resolveClaudeModelForExecution(claudeContextModel.model, { useRouter, log });
    // Issue #2130: Formal AI runs the native CLI against a local Formal AI server (no argv wrapper).
    const toolInvocation = await resolveFormalAiToolExecution({ tool: 'claude', model: argv.model, toolPath: claudePath, workdir: tempDir, log, verbose: argv.verbose, prepareOnly: isPrepareOnly(argv) });
    const resolvedPlanModel = argv.planModel ? await resolveClaudeModelForExecution(argv.planModel, { useRouter, log }) : undefined; // Issue #1223
    const resolvedSubAgentModel = argv.subAgentModel ? mapClaudeSubAgentModelToEnvValue(argv.subAgentModel) : undefined; // Issue #1978
    const effectiveModel = resolvedPlanModel ? 'opusplan' : mappedModel;
    const resolvedExecutionModel = resolvedPlanModel ? mappedModel : undefined;
    // Issue #1949: Let Claude Code's `--fallback-model` handle transient overloads and retry
    // the primary each turn. Only for plain `--model` runs with a distinct fallback.
    const mappedFallbackModel = argv.fallbackModel ? await resolveClaudeModelForExecution(argv.fallbackModel, { useRouter, log }) : undefined;
    const useClaudeFallbackModel = !resolvedPlanModel && mappedFallbackModel && mappedFallbackModel !== effectiveModel;
    const initialSessionId = isPrepareOnly(argv) ? null : await claimClaudeId({ resume: argv.resume, log });
    let claudeArgs = `--output-format stream-json --verbose --dangerously-skip-permissions --model ${effectiveModel}`;
    if (useClaudeFallbackModel) claudeArgs += ` --fallback-model ${mappedFallbackModel}`;
    let queuedFeedback = [];
    let bidirectionalHandlerFinalized = false;
    const finalizeAttemptInput = async () => {
      if (!bidirectionalHandlerFinalized) {
        bidirectionalHandlerFinalized = true;
        queuedFeedback = await finalizeBidirectionalHandler(bidirectionalHandler, log);
      }
      return queuedFeedback;
    };
    // Issue #817: When --accept-incomming-comments-as-input is set and we are
    // not resuming a prior session, drive Claude via NDJSON stream-json input
    // so incoming PR comments can be streamed as additional user turns.
    const streamingInput = !!(argv.acceptIncommingCommentsAsInput && bidirectionalHandler && !argv.resume);
    if (argv.resume) {
      await log(`🔄 Resuming from session: ${argv.resume}`);
      claudeArgs = `--resume ${argv.resume} ${claudeArgs}`;
    }
    const claudeWorkLanguage = await import('../../i18n/i18n.mjs').then(i18n => i18n.getWorkLocale?.() ?? null).catch(() => null);
    await ensureClaudeQuietConfig({ log, workLanguage: claudeWorkLanguage });
    const { mcpConfigPath, disallowedToolsList } = await resolveClaudeSessionToolFlags({ argv, log, fallbackBuildMcpConfigWithoutPlaywright: buildMcpConfigWithoutPlaywright, projectDir: tempDir });
    if (mcpConfigPath) temporaryMcpFiles.add(mcpConfigPath);
    if (initialSessionId) claudeArgs += ' --session-id ' + initialSessionId;
    if (mcpConfigPath) claudeArgs += ` --strict-mcp-config --mcp-config "${mcpConfigPath}"`;
    const { args: repositoryPluginArgs } = await resolveRepositoryClaudePluginArgs({ projectDir: tempDir, log }); // Issue #3785: repository plugins, this session only
    for (let i = 1; i < repositoryPluginArgs.length; i += 2) claudeArgs += ` --plugin-dir "${repositoryPluginArgs[i]}"`;
    if (disallowedToolsList.length) claudeArgs += ` --disallowedTools ${disallowedToolsList.join(' ')}`;
    if (streamingInput) {
      // Prompt is delivered as the first NDJSON frame on stdin (not as -p).
      claudeArgs += ` -p --input-format stream-json --append-system-prompt ${shellQuote(systemPrompt)}`;
    } else {
      claudeArgs += ` -p ${shellQuote(promptForAttempt)} --append-system-prompt ${shellQuote(systemPrompt)}`;
    }
    const fullCommand = `(cd "${tempDir}" && ${toolInvocation.displayCommand} ${claudeArgs} | jq -c .)`;
    // PR #4083 feedback: the exact final prompts, always logged in full (not only with --verbose).
    await logFinalPrompts({
      log,
      tool: 'claude',
      prompts: [
        { kind: 'user', text: promptForAttempt, delivery: streamingInput ? 'the first stream-json frame on stdin' : 'the -p argument', keepEmpty: true },
        { kind: 'system', text: systemPrompt, delivery: 'the --append-system-prompt argument' },
      ],
    });
    const preparedResult = await logPreparedToolCommand({ argv, fullCommand, log, formatAligned });
    if (preparedResult) {
      temporaryMcpFiles.delete(mcpConfigPath);
      return preparedResult;
    }
    try {
      const { thinkingBudget: resolvedThinkingBudget, thinkLevel, isNewVersion, maxBudget } = await resolveThinkingSettings({ ...argv, model: effectiveModel }, log);
      const { parsed: requestedSubSessionSize, contextWindowTokens: fetchedContextWindowTokens } = await resolveSubSessionSize({ rawValue: argv.subSessionSize, tool: 'claude', modelId: effectiveModel, fetchModelInfo, log });
      // Issue #2771: a short-context run never compacts above its pricing tier, and percentages are of the window it really has.
      const { parsed: parsedSubSessionSize, capped: subSessionSizeCapped } = capSubSessionSizeToShortContext(requestedSubSessionSize, { longContext: claudePricingTier.longContext, shortContextTokens: claudePricingTier.shortContextTokens });
      const contextWindowTokens = !claudePricingTier.longContext && requestedSubSessionSize.kind === 'percent' ? claudePricingTier.shortContextTokens : fetchedContextWindowTokens;
      await log(`💰 Pricing tier: ${describePricingTier(claudePricingTier)}${claudeContextModel.changed ? ` — model ${argv.model} runs as ${claudeContextModel.model}` : ''}${subSessionSizeCapped ? ` — --sub-session-size capped to ${parsedSubSessionSize.tokens} tokens` : ''}`, { verbose: !claudeContextModel.changed && !subSessionSizeCapped });
      // Issue #817: streaming mode sets exitAfterStopDelayMs=60000 so the headless Claude process stays alive between NDJSON turns.
      // Issue #2130: `toolInvocation.env` points the native CLI at the local Formal AI server (base URL + API key).
      if (!useRouter) await ensureClaudeAuthAuthority({ env: process.env, establish: false, verbose: !!argv.verbose }).catch(error => log(`❌ ${error.message}`, { level: 'error' }).then(() => Promise.reject(error)));
      const claudeEnv = { ...getClaudeEnv({ thinkingBudget: resolvedThinkingBudget, model: effectiveModel, thinkLevel, maxBudget, planModel: resolvedPlanModel, executionModel: resolvedExecutionModel, subAgentModel: resolvedSubAgentModel, showThinkingContent: argv.showThinkingContent, exitAfterStopDelayMs: streamingInput ? 60_000 : undefined, subSessionSize: parsedSubSessionSize, contextWindowTokens, pricingTier: claudePricingTier }), ...toolInvocation.env, ...buildGeolocationEnv(argv), ...taskEnv };
      const appliedLevel = claudeThinkingLabel(effectiveModel, claudeEnv, maxBudget);
      if (isNewVersion || claudeEnv.CLAUDE_CODE_EFFORT_LEVEL || thinkLevel === 'adaptive' || thinkLevel === 'off') recordThinking(argv, appliedLevel);
      if (useRouter) claudeEnv.HIVE_MIND_USE_ROUTER = '1';
      if (argv.verbose) claudeEnv.ANTHROPIC_LOG = 'debug';
      claudeBaseUrl = (await claudeAttribution.prepareEnv(claudeEnv)).ANTHROPIC_BASE_URL || null; // Issue #3279: attribution hooks via GIT_CONFIG_*; endpoint kept for pricing
      const modelMaxOutputTokens = getMaxOutputTokensForModel(effectiveModel);
      if (argv.verbose) {
        await log(`📊 CLAUDE_CODE_MAX_OUTPUT_TOKENS: ${modelMaxOutputTokens}, MCP_TIMEOUT: ${claudeCode.mcpTimeout}ms, MCP_TOOL_TIMEOUT: ${claudeCode.mcpToolTimeout}ms, ANTHROPIC_LOG: debug`, { verbose: true });
        if (resolvedPlanModel) await log(`📊 opusplan: plan=${resolvedPlanModel}, exec=${resolvedExecutionModel}`, { verbose: true });
        if (claudeEnv.CLAUDE_CODE_SUBAGENT_MODEL) await log(`📊 CLAUDE_CODE_SUBAGENT_MODEL: ${claudeEnv.CLAUDE_CODE_SUBAGENT_MODEL}`, { verbose: true });
        if (claudeEnv.MAX_THINKING_TOKENS !== undefined) await log(`📊 MAX_THINKING_TOKENS: ${claudeEnv.MAX_THINKING_TOKENS}`, { verbose: true });
        if (claudeEnv.CLAUDE_CODE_EFFORT_LEVEL) await log(`📊 CLAUDE_CODE_EFFORT_LEVEL: ${claudeEnv.CLAUDE_CODE_EFFORT_LEVEL}`, { verbose: true });
        if (claudeEnv.CLAUDE_CODE_SHOW_THINKING) await log(`📊 CLAUDE_CODE_SHOW_THINKING: ${claudeEnv.CLAUDE_CODE_SHOW_THINKING}`, { verbose: true });
        // Issue #1706 / #2771: log applied env vars (--disable-1m-context, --sub-session-size, --speed).
        const sub1706 = ['CLAUDE_CODE_DISABLE_FAST_MODE', 'CLAUDE_CODE_DISABLE_1M_CONTEXT', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'].filter(k => claudeEnv[k]).map(k => `${k}=${claudeEnv[k]}`);
        if (sub1706.length) await log(`📊 ${sub1706.join(', ')}`, { verbose: true });
        if (argv._thinking?.level) await log(`📊 Thinking level: ${argv._thinking.level}`, { verbose: true });
      }
      // Issue #3282: command-stream quotes each value itself. Extra "..." around one reached Claude as \" (and older command-stream let /bin/sh expand it).
      const mcpDisableArgs = [...(mcpConfigPath ? ['--strict-mcp-config', '--mcp-config', mcpConfigPath] : []), ...repositoryPluginArgs];
      const disallowedToolsArgs = disallowedToolsList.length ? ['--disallowedTools', ...disallowedToolsList] : [];
      const fallbackModelArgs = useClaudeFallbackModel ? ['--fallback-model', mappedFallbackModel] : []; // Issue #1949: Claude Code's per-request overload fallback
      if (useClaudeFallbackModel && argv.verbose) await log(`📊 Claude --fallback-model: ${mappedFallbackModel} (Issue #1949 — primary --model ${effectiveModel} stays stable across overload retries)`, { verbose: true });
      argv._compaction = { window: claudeEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW, pct: claudeEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, capped: subSessionSizeCapped };
      await assertAdmittedClaudeAuth({ env: { ...process.env, ...claudeEnv } });
      routerGuardEnv = { ...process.env, ...claudeEnv };
      assertRouterTaskAuthentication({ tool: argv.tool || 'claude', cwd: tempDir, env: routerGuardEnv });
      execCommand = startClaudeNativeCommand({ $, tempDir, claudeEnv, command: toolInvocation.command, resume: argv.resume, initialSessionId, streamingInput, effectiveModel, fallbackModelArgs, mcpDisableArgs, disallowedToolsArgs, promptForAttempt, systemPrompt });
      routerStream = streamWithRouterAuthenticationGuard({ command: execCommand, tool: argv.tool || 'claude', env: routerGuardEnv, cwd: tempDir, log });
      if (streamingInput) {
        await attachStreamingInput(bidirectionalHandler, execCommand, promptForAttempt, log, !!argv.verbose);
      }
      await log(`${formatAligned('📋', 'Command details:', '')}`);
      await log(formatAligned('📂', 'Working directory:', tempDir, 2));
      await log(formatAligned('🌿', 'Branch:', branchName, 2));
      await log(formatAligned('🤖', 'Model:', `Claude ${argv.model.toUpperCase()}`, 2));
      if (argv.fork && forkedRepo) {
        await log(formatAligned('🍴', 'Fork:', forkedRepo, 2));
      }
      await log(`\n${formatAligned('▶️', 'Streaming output:', '')}\n`);
      let exitCode = 0;
      let stdoutLineBuffer = '';
      const stderrObserver = createClaudeStderrObserver({ evidence: usageLimitEvidence, errors: stderrErrors });
      let resultEventReceived = false;
      const printTurn = createClaudePrintTurnTracker(); // Issue #2301
      let postResultCancelledToolResultCount = 0;
      let subagentToolResultErrorCount = 0;
      let forceExitTriggered = false;
      let firstChunkReceived = false;
      let isStartupTimeout = false;
      let lastEventTime = null;
      let isActivityTimeout = false;
      // Issue #1516: Kill process group (-pid) so leaked /bin/sh children don't survive
      // prettier-ignore
      const killProcessTree = signal => { try { const pid = execCommand.pid || execCommand._pid; if (pid) { process.kill(-pid, signal); return; } } catch { /* not group leader */ } execCommand.kill(signal); };
      const forceExitOnTimeout = async () => {
        if (forceExitTriggered) return;
        forceExitTriggered = true;
        await log(`⚠️ Stream timeout — sending SIGTERM for graceful shutdown (Issue #1280, #1510, #1516)`, { verbose: true });
        try {
          if (execCommand.kill) {
            killProcessTree('SIGTERM');
            // Issue #1346/#1510: Follow up with SIGKILL after 5s if still alive
            const t = setTimeout(() => {
              try {
                // Issue #3015: result.code is set once the shell exits, while the CLI in its group can still run.
                const pid = execCommand.pid || execCommand._pid;
                if (pid ? isProcessGroupAlive(pid) : !execCommand.result?.code) {
                  log(`⚠️ Process tree did not exit after SIGTERM, sending SIGKILL (Issue #1516)`, { verbose: true });
                  killProcessTree('SIGKILL');
                }
              } catch {
                /* exited */
              }
            }, 5000);
            t.unref();
          }
        } catch (e) {
          await log(`   Warning: Could not kill process: ${e.message}`, { verbose: true });
        }
      };
      // Issue #1472/#1475: Startup timeout — force-kill if no output within streamStartupMs
      if (timeouts.streamStartupMs > 0) {
        startupTimeoutId = setTimeout(async () => {
          if (!firstChunkReceived && !forceExitTriggered) {
            isStartupTimeout = true; // Issue #1472/#1475: Flag for retry logic
            await log(`\n⚠️ No output from Claude CLI after ${timeouts.streamStartupMs / 1000}s — force-killing (Issue #1472/#1475)`, { level: 'warning' });
            await forceExitOnTimeout();
          }
        }, timeouts.streamStartupMs);
        startupTimeoutId.unref();
      }
      // Issue #1472: Helper to reset activity timeout on each stdout chunk
      const resetActivityTimeout = () => {
        if (timeouts.streamActivityMs > 0 && !resultClose.isAwaitingExit()) {
          if (activityTimeoutId) clearTimeout(activityTimeoutId);
          activityTimeoutId = setTimeout(async () => {
            if (!forceExitTriggered && !resultClose.isAwaitingExit()) {
              isActivityTimeout = true;
              const idleSeconds = lastEventTime ? `${Math.round((Date.now() - lastEventTime) / 1000)}s` : 'unknown';
              await log(`\n⚠️ No stream output for ${timeouts.streamActivityMs / 1000}s after previous activity (idle: ${idleSeconds}) — force-killing (Issue #1472)`, { level: 'warning' });
              await forceExitOnTimeout();
            }
          }, timeouts.streamActivityMs);
          activityTimeoutId.unref();
        }
      };
      const baseBranchCommandIntervention = createPullRequestBaseBranchCommandIntervention({
        expectedBaseBranch,
        prNumber,
        log,
        toolLabel: 'Claude',
        sendInput: message => (streamingInput && bidirectionalHandler?.sendFeedback ? bidirectionalHandler.sendFeedback(message, { kind: 'metadata' }) : false),
        stopSession: async () => {
          if (forceExitTriggered || !execCommand?.kill) return false;
          forceExitTriggered = true;
          killProcessTree('SIGTERM');
          return true;
        },
      });
      // Issue #1280/#3015: stop a CLI that does not exit after its result, but not while print mode
      // is still waiting for background tasks (up to its own CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).
      resultClose = createClaudeResultCloseController({ streamCloseMs: timeouts.resultStreamCloseMs, printBgWaitCeilingMs: claudeCode.printBgWaitCeilingMs, fallbackWaitMs: timeouts.streamActivityMs, log, isForceExitTriggered: () => forceExitTriggered, onTimeout: forceExitOnTimeout, onTurnReopened: () => resetActivityTimeout() });
      const observeAccessError = async (data, message) => {
        const observed = detectSubscriptionError({ message, tool: 'claude', ...getClaudeApiErrorMetadata(data) });
        if (!observed) return;
        const earlier = subscriptionError;
        subscriptionError = preferClaudeAccessError(earlier, observed);
        if (subscriptionError.verifiable && !earlier?.verifiable) await log(formatSubscriptionDetectionLine(subscriptionError));
        if (subscriptionError !== earlier) {
          await log(`   code=${subscriptionError.code || 'n/a'} type=${subscriptionError.apiErrorType || 'n/a'} http=${subscriptionError.apiErrorStatus || 'n/a'} terminal_reason=${data.terminal_reason || 'n/a'} request_id=${data.request_id || 'unknown'}`, { verbose: true });
        }
      };
      const observeAssistantAccessError = async data => {
        const message = getClaudeMessageContent(data)
          .filter(item => item.type === 'text' && item.text)
          .map(item => item.text)
          .join('\n');
        await observeAccessError(data, message);
        if (subscriptionError && message) lastMessage = message;
      };
      // Apply the same result semantics to NDJSON lines and the final unterminated buffer.
      const processResultEvent = async data => {
        resultEventReceived = true;
        await resultClose.onResult();
        // Issue #1708: result event = AI is idle and waiting for next
        // user input. Flush any frames queued by --queue-comments-to-input.
        if (bidirectionalHandler && typeof bidirectionalHandler.markAiIdle === 'function') {
          try {
            await bidirectionalHandler.markAiIdle();
          } catch (idleErr) {
            if (argv.verbose) await log(`⚠️ Bidirectional mode: markAiIdle error: ${idleErr.message}`, { verbose: true });
          }
        }
        // Issue #2687: error results can also carry subtype: success.
        const resultFailed = data.is_error === true || data.terminal_reason === 'api_error' || data.api_error_code === SUBSCRIPTION_ERROR_KINDS.ORGANIZATION_ON_HOLD;
        resultSuccessReceived = data.subtype === 'success' && !resultFailed;
        if (resultSuccessReceived) subscriptionError = null;
        await log(`📌 Claude result: subtype=${data.subtype || 'unknown'} is_error=${data.is_error === true} api_error=${data.api_error || 'none'} http=${data.api_error_status || 'n/a'}`, { verbose: true });
        const capturedCost = await captureAnthropicResultCost({ data, model: argv.model, log });
        if (capturedCost?.total !== undefined) anthropicTotalCostUSD = capturedCost.total;
        if (capturedCost?.fallback !== undefined) anthropicCostFromAnyResult = capturedCost.fallback;
        // Issue #1263: Extract result summary (AI's summary of work done) for --attach-solution-summary
        if (resultSuccessReceived && data.result && typeof data.result === 'string') {
          resultSummary = data.result;
          await log('📝 Captured result summary from Claude output', { verbose: true });
        }
        if (data.num_turns !== undefined) {
          resultNumTurns = data.num_turns;
          await log(`📊 Session num_turns: ${resultNumTurns}`, { verbose: true });
        }
        if (resultSuccessReceived && data.modelUsage) resultModelUsage = data.modelUsage; // Issue #1454
        if (resultFailed) {
          const providerMessage = typeof data.result === 'string' ? data.result : Array.isArray(data.errors) ? data.errors.filter(error => typeof error === 'string').join('\n') : '';
          lastMessage = providerMessage || JSON.stringify(data);
          await observeAccessError(data, providerMessage);
          const subtype = data.subtype || 'unknown';
          if (subtype === 'error_during_execution') {
            errorDuringExecution = true;
            if ((data.errors || []).some(e => isENOSPC(e))) {
              commandFailed = true;
              await log('❌ ENOSPC: No space left on device. Free disk space (check ~/.claude/debug).');
            } else {
              await log(`⚠️ Error during execution (subtype: ${subtype}) - work may be completed`, { verbose: true });
            }
          } else {
            commandFailed = true;
            await log(`⚠️ Detected error from Claude CLI (subtype: ${subtype})`, { verbose: true });
          }
          if (data.api_error === 'usage_limit_reached' || isUsageLimitError(lastMessage)) {
            commandFailed = true;
            limitReached = true;
            await log('⚠️ Detected session limit in result', { verbose: true });
          }
          if (lastMessage.includes('Internal server error') && !lastMessage.includes('Overloaded')) {
            isInternalServerError = true;
          }
          // Issue #1353: Detect "Request timed out" from Claude CLI
          if (lastMessage.includes('Request timed out')) {
            isRequestTimeout = true;
            await log('⏱️ Detected request timeout from Claude CLI (will retry with --resume)', { verbose: true });
          }
          // Issue #1924: server-side temporary rate limiting (HTTP 429) is a transient
          // throttle ("...not your usage limit..."), so retry with --resume. Issue #1935
          // (regression from #1924): account usage limits ("session limit" / "weekly limit")
          // ALSO arrive with api_error_status === 429 plus an explicit reset time, so the
          // isUsageLimitError() guard routes those to the usage-limit handler below instead.
          if (data.api_error_status === 429 && data.api_error !== 'usage_limit_reached' && !isUsageLimitError(lastMessage)) {
            isRateLimitError = true;
            await log(`⚠️ Detected server-side rate limiting (429) from Claude CLI (will retry with --resume). request_id=${data.request_id || 'unknown'}`, { verbose: true });
          }
          // Issue #1834: Detect corrupted extended-thinking-block 400 (un-resumable session).
          // Capture diagnostics (request id, content path) to aid debugging and upstream reports.
          if ((lastMessage.includes('thinking') || lastMessage.includes('redacted_thinking')) && lastMessage.includes('cannot be modified')) {
            const contentPath = (lastMessage.match(/messages\.\d+\.content\.\d+/) || [])[0] || 'unknown';
            await log(`🧠 Detected corrupted thinking-block error (un-resumable session). request_id=${data.request_id || 'unknown'}, at=${contentPath}. Will discard the session and restart fresh (Issue #1834, upstream anthropics/claude-code#63147).`, { verbose: true });
          }
        }
      };
      for await (const chunk of routerStream) {
        // Issue #1510: Continue processing stream after SIGTERM to capture final output
        // The stream will naturally end when the process exits (SIGTERM) or is force-killed (SIGKILL after 5s)
        if (!firstChunkReceived) {
          // Issue #1472/#1475: Clear startup timeout on first output
          firstChunkReceived = true;
          if (startupTimeoutId) {
            clearTimeout(startupTimeoutId);
            startupTimeoutId = null;
          }
        }
        if (chunk.type === 'stdout') {
          const output = chunk.data.toString();
          resetActivityTimeout(); // Issue #1472: Reset activity timeout on each stdout chunk
          // Append to buffer and split; keep last element (may be incomplete) for next chunk
          stdoutLineBuffer += output;
          const lines = stdoutLineBuffer.split('\n');
          stdoutLineBuffer = lines.pop() || '';
          // Parse each complete NDJSON line
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const data = sanitizeObjectStrings(JSON.parse(line));
              if (data === null || typeof data !== 'object') continue; // Issue #1968: skip bare null/primitive NDJSON lines
              await claudeAttribution.observe(data); // Issue #3279
              // Issue #1510: Track last event time for all modes (not just interactive)
              // so activity timeout can report accurate idle duration
              lastEventTime = Date.now();
              if (interactiveHandler) {
                if (!interactiveHandler._firstEventLogged) {
                  interactiveHandler._firstEventLogged = true;
                  await log(`🔌 Interactive mode: First event received (type: ${data.type || 'unknown'}) — stream is active`, { verbose: true });
                }
                try {
                  await interactiveHandler.processEvent(data);
                } catch (interactiveError) {
                  await log(`⚠️ Interactive mode error: ${interactiveError.message}`, { verbose: true });
                }
              }
              await log(JSON.stringify(data, null, 2));
              await baseBranchCommandIntervention.handleStreamEvent(data);
              if (!sessionId && data.session_id) {
                sessionId = data.session_id;
                await log(`📌 Session ID: ${sessionId}`);
                await recordAgentId(sessionId, { log });
                // Issue #2160: shared implementation, so restart/watch iterations rename their
                // logs too and a caller that forgets the accessors gets a named reason.
                const renameResult = await renameLogToSessionId({ sessionId, getLogFile, setLogFile, log });
                if (!renameResult.ok && renameResult.error) {
                  reportError(renameResult.error, {
                    context: 'rename_session_log',
                    sessionId,
                    sessionLogFile: renameResult.sessionLogFile,
                    operation: 'rename_log_file',
                  });
                }
              }
              const eventFacts = collectClaudeStreamEventFacts(data);
              usageLimitEvidence.observeEvent(data);
              // Issue #2840: the model that actually runs, recorded as it arrives so a crash or kill keeps it.
              for (const observed of extractClaudeEventModelIds(data)) {
                if (recordObservedModel({ ...observed, requestedModel: argv.model })) await log(`🤖 Model reported by Claude (${observed.source}${observed.fromSubagent ? ', sub-agent' : ''}): ${observed.modelId}`);
              }
              const afterResult = printTurn.observeEvent(data).afterResult && !streamingInput;
              if (!afterResult) retryProgress.observe(data);
              await retryProgress.flushLog();
              await resultClose.observeEvent(data);
              terminalToolResult = updateTerminalToolResult(terminalToolResult, eventFacts, { afterResult });
              messageCount += eventFacts.messageCountDelta;
              toolUseCount += eventFacts.toolUseCountDelta;
              if (eventFacts.lastText && !afterResult) lastMessage = assistantProgress = eventFacts.lastText;
              if (!resultSummary && eventFacts.compactionSummary) {
                resultSummary = eventFacts.compactionSummary;
                await log('📝 Captured fallback summary from Claude compaction context', { verbose: true });
              }
              if (eventFacts.subagentToolResultError) {
                subagentToolResultErrorCount++;
                await log(`ℹ️ Subagent tool result error (handled by the subagent): ${eventFacts.subagentToolResultError.substring(0, 200)}`, { verbose: true });
              } else if (afterResult && eventFacts.toolResultError) {
                postResultCancelledToolResultCount++;
              } else if (eventFacts.toolResultError) {
                // Issue #2160: an in-session tool failure the AI handles itself is not a warning,
                // and it must not replace the last assistant message — that message is what a
                // truncated-stream failure is reported "after".
                if (eventFacts.toolResultErrorIsBenign) {
                  lastBenignToolResultError = eventFacts.toolResultError;
                  await log(`ℹ️ In-session tool result (${eventFacts.toolResultErrorCategory}): ${eventFacts.toolResultError.substring(0, 200)}`, { verbose: true });
                } else {
                  lastToolResultError = eventFacts.toolResultError;
                  await log(`⚠️ Tool result error detected: ${eventFacts.toolResultError.substring(0, 200)}`, { verbose: true });
                }
              } else if (eventFacts.toolResultObserved && !afterResult) {
                lastToolResultError = null;
                lastBenignToolResultError = null;
              }
              // Issue #2247 (H4): a session that keeps making the same failing tool
              // call is not working, it is looping. Stop it here instead of letting
              // it spend the whole context budget (547 repeats in the Kotlin run).
              if (!repeatedToolCallFailure) {
                const toolCallLoop = repeatedToolCallBreaker.observe(data);
                if (toolCallLoop) {
                  repeatedToolCallFailure = publishRepeatedToolCallVerdict(toolCallLoop);
                  await log(`\n🛑 ${toolCallLoop.reason}`, { level: 'error' });
                  await log('   Stopping the session — repeating it cannot make progress (issue #2247).', { level: 'error' });
                  if (!forceExitTriggered && execCommand?.kill) {
                    forceExitTriggered = true;
                    killProcessTree('SIGTERM');
                  }
                }
              }
              // Issue #1708: signal busy/idle to the bidirectional handler so
              // queue-comments-to-input mode can hold frames until the AI is
              // idle. Any assistant/tool_use/system event means the AI is
              // actively processing; a result event means the turn is done
              // and queued frames can flush.
              if (bidirectionalHandler) {
                if (data.type === 'assistant' || data.type === 'tool_use' || data.type === 'tool_result') {
                  if (typeof bidirectionalHandler.markAiBusy === 'function') {
                    bidirectionalHandler.markAiBusy();
                  }
                }
              }
              if (progressMonitor) await progressMonitor.processStreamEvent(data).catch(e => log(`⚠️ Progress: ${e.message}`, { verbose: true }));
              if (data.type === 'result') await processResultEvent(data);
              if (data.type === 'text' && data.text) lastMessage = assistantProgress = data.text;
              else if (data.type === 'error') {
                lastMessage = stringifyErrorValue(data.error, { fallback: JSON.stringify(data) }); // Issue #2141: `data.error` is often an object; render it as text so the reason is never "[object Object]" and the substring checks below get a real string
                if (lastMessage.includes('Internal server error')) isInternalServerError = true;
              }
              // Issue #1491: Track token usage from stream events for independent calculation
              if (data.type === 'assistant' && data.message && data.message.usage) {
                const u = data.message.usage;
                if (u.input_tokens) streamTokenUsage.inputTokens += u.input_tokens;
                if (u.cache_creation_input_tokens) streamTokenUsage.cacheCreationTokens += u.cache_creation_input_tokens;
                if (u.cache_read_input_tokens) streamTokenUsage.cacheReadTokens += u.cache_read_input_tokens;
                if (u.output_tokens) streamTokenUsage.outputTokens += u.output_tokens;
                streamTokenUsage.eventCount++;
                // Issue #1590: Accumulate per-sub-agent usage from parent_tool_use_id
                if (data.parent_tool_use_id && subAgentCallsByToolUseId.has(data.parent_tool_use_id)) {
                  accumulateSubAgentUsage(subAgentCallsByToolUseId.get(data.parent_tool_use_id), u);
                }
              }
              // Issue #1590: Capture total_tokens from task_notification (completed sub-agent)
              if (data.type === 'system' && data.subtype === 'task_notification' && data.status === 'completed' && data.tool_use_id) {
                const callEntry = subAgentCallsByToolUseId.get(data.tool_use_id);
                if (callEntry && data.usage && data.usage.total_tokens) {
                  callEntry.usage.totalTokens = data.usage.total_tokens;
                  await log(`🤖 Sub-agent "${callEntry.description || 'unknown'}" completed: ${data.usage.total_tokens} total tokens`, { verbose: true });
                }
              }
              // The synthetic assistant event can carry a diagnosis before, or without, a result.
              if (data.type === 'assistant' && data.is_api_error_message === true) await observeAssistantAccessError(data);
              if (data.type === 'assistant' && data.message && data.message.content) {
                const content = getClaudeMessageContent(data);
                for (const item of content) {
                  if (item.type === 'text' && item.text) {
                    // Check for the specific 500/529 overload error pattern (Issue #1439: 529 is also an overload)
                    if ((item.text.includes('API Error: 500') || item.text.includes('API Error: 529')) && (item.text.includes('api_error') || item.text.includes('overloaded_error')) && item.text.includes('Overloaded')) {
                      isOverloadError = true;
                      lastMessage = item.text;
                      await log(`⚠️ Detected API overload error${item.text.includes('529') ? ' (529)' : ' (500)'}`, { verbose: true });
                    }
                    if (item.text.includes('API Error: 500') && item.text.includes('Internal server error') && !item.text.includes('Overloaded')) {
                      isInternalServerError = true;
                      lastMessage = item.text;
                    }
                    // Check for 503 errors
                    if (item.text.includes('API Error: 503') || (item.text.includes('503') && item.text.includes('upstream connect error')) || (item.text.includes('503') && item.text.includes('remote connection failure'))) {
                      is503Error = true;
                      lastMessage = item.text;
                      await log('⚠️ Detected 503 network error', { verbose: true });
                    }
                    // Issue #1353: Detect "Request timed out" in assistant text content
                    if (item.text === 'Request timed out' || item.text.includes('Request timed out')) {
                      isRequestTimeout = true;
                      lastMessage = item.text;
                      await log('⏱️ Detected request timeout in assistant message (will retry with --resume)', { verbose: true });
                    }
                  }
                  // Issue #1590: Track sub-agent calls (Agent tool invocations) for per-call stats
                  if (item.type === 'tool_use' && item.name === 'Agent') {
                    const callEntry = createSubAgentCallEntry(item);
                    subAgentCalls.push(callEntry);
                    if (item.id) subAgentCallsByToolUseId.set(item.id, callEntry);
                    await log(`🤖 Sub-agent call #${subAgentCalls.length}: "${callEntry.description || 'unknown'}" (model: ${callEntry.model || 'default'})`, { verbose: true });
                  }
                }
              }
            } catch (parseError) {
              // JSON parse errors are expected for non-JSON output
              // Only report in verbose mode
              if (global.verboseMode) {
                reportError(parseError, {
                  context: 'parse_claude_output',
                  line,
                  operation: 'parse_json_output',
                  level: 'debug',
                });
              }
              // Not JSON or parsing failed, output as-is if it's not empty
              if (line.trim() && !line.includes('node:internal')) {
                await log(line, { stream: 'stdout' });
                if (!usageLimitEvidence.observeRawLine(line).isDebugOutput && !isSourceFragmentErrorText(line)) lastMessage = line; // Issue #3570: a base64 debug dump is not a failure reason; #4077: nor is a printed-object/source fragment
                // Issue #1015: Detect terms acceptance prompt (non-JSON "[ACTION REQUIRED]..." message)
                const termsAcceptancePattern = /\[ACTION REQUIRED\].*terms|must run.*claude.*review.*terms/i;
                if (termsAcceptancePattern.test(line)) {
                  commandFailed = true;
                  await log('\n❌ Claude Code requires terms acceptance - please run `claude` interactively to accept the updated terms\n   This is not an error in your code, but Claude CLI needs human interaction.', { level: 'error' });
                }
              }
            }
          }
        }
        if (chunk.type === 'stderr') {
          const errorOutput = chunk.data.toString();
          if (errorOutput) {
            await log(errorOutput, { stream: 'stderr' });
            // Issue #1437: Detect x-should-retry: false — non-transient error, fail fast
            if (!apiMarkedNotRetryable && (errorOutput.includes('not retryable') || errorOutput.includes("'x-should-retry': 'false'") || errorOutput.includes('"x-should-retry": "false"'))) {
              apiMarkedNotRetryable = true;
              await log('⚠️ API signaled error is not retryable (x-should-retry: false)', { verbose: true });
            }
            const ceilingSeconds = printTurn.observeStderr(errorOutput);
            if (ceilingSeconds !== null) await log(`⚠️ Claude Code print mode reached its ${ceilingSeconds}s background-task wait ceiling and is stopping background tasks (issue #2301)`, { level: 'warning' });
            stderrObserver.write(errorOutput);
          }
        } else if (chunk.type === 'exit') {
          // command-stream v0.9.4 stream() did not yield exit chunks (Issue #1280); newer releases do.
          // Issue #3015: our own SIGTERM after a successful result (exit 143) is not a failure.
          const exitVerdict = interpretClaudeExitCode({ code: chunk.code, forceExitTriggered, resultCloseTimeoutFired: resultClose.state().timeoutFired, resultSuccessReceived });
          exitCode = exitVerdict.exitCode;
          if (exitVerdict.failed) commandFailed = true;
          if (exitVerdict.ignored) await log(`ℹ️ ${exitVerdict.reason} (Issue #3015)`, { verbose: true });
        }
      }

      // Issue #1183: Process remaining buffer content - extract cost from result type if present
      stderrObserver.flush();
      // Issue #1472: Also forward remaining buffer events to interactive handler
      if (stdoutLineBuffer.trim()) {
        try {
          const data = sanitizeObjectStrings(JSON.parse(stdoutLineBuffer));
          await log(JSON.stringify(data, null, 2));
          sessionId ||= data.session_id || null;
          await baseBranchCommandIntervention.handleStreamEvent(data);
          const eventFacts = collectClaudeStreamEventFacts(data);
          usageLimitEvidence.observeEvent(data);
          const afterResult = printTurn.observeEvent(data).afterResult && !streamingInput;
          await resultClose.observeEvent(data);
          terminalToolResult = updateTerminalToolResult(terminalToolResult, eventFacts, { afterResult });
          messageCount += eventFacts.messageCountDelta;
          toolUseCount += eventFacts.toolUseCountDelta;
          if (eventFacts.lastText && !afterResult) lastMessage = assistantProgress = eventFacts.lastText;
          if (!resultSummary && eventFacts.compactionSummary) resultSummary = eventFacts.compactionSummary;
          // Issue #2160: same classification as the streaming path above.
          if (eventFacts.subagentToolResultError) {
            subagentToolResultErrorCount++;
          } else if (afterResult && eventFacts.toolResultError) {
            postResultCancelledToolResultCount++;
          } else if (eventFacts.toolResultError && eventFacts.toolResultErrorIsBenign) {
            lastBenignToolResultError = eventFacts.toolResultError;
          } else if (eventFacts.toolResultError) {
            lastToolResultError = eventFacts.toolResultError;
          } else if (eventFacts.toolResultObserved && !afterResult) {
            lastToolResultError = null;
            lastBenignToolResultError = null;
          }
          if (data?.type === 'result') await processResultEvent(data);
          if (data.type === 'assistant' && data.is_api_error_message === true) await observeAssistantAccessError(data);
          // Issue #1472: Forward remaining buffer event to interactive handler (was previously missed)
          if (interactiveHandler) {
            try {
              await interactiveHandler.processEvent(data);
            } catch (interactiveError) {
              await log(`⚠️ Interactive mode error (remaining buffer): ${interactiveError.message}`, { verbose: true });
            }
          }
          if (progressMonitor) await progressMonitor.processStreamEvent(data, true).catch(e => log(`⚠️ Progress: ${e.message}`, { verbose: true }));
        } catch {
          if (!stdoutLineBuffer.includes('node:internal')) await log(stdoutLineBuffer, { stream: 'stdout' });
          if (!usageLimitEvidence.observeRawLine(stdoutLineBuffer).isDebugOutput && !isSourceFragmentErrorText(stdoutLineBuffer)) lastMessage = stdoutLineBuffer; // Issue #4077
        }
      }
      if (startupTimeoutId) {
        clearTimeout(startupTimeoutId);
        startupTimeoutId = null;
      }
      if (activityTimeoutId) {
        clearTimeout(activityTimeoutId);
        activityTimeoutId = null;
      }
      resultClose.stop(); // Issue #1280
      if (resultEventReceived) {
        await log(forceExitTriggered ? '⚠️ Stream exited via force-kill timeout' : '✅ Stream closed normally after result event', { verbose: true });
      }
      if (execCommand.result && typeof execCommand.result.code === 'number') {
        const resultExitCode = execCommand.result.code;
        // Specifically detect "command not found" via exit code 127
        if (resultExitCode === 127 && !commandFailed) {
          commandFailed = true;
          await log(`\n❌ Command not found (exit code 127) - "${claudePath}" is not installed or not in PATH\n   Please ensure Claude CLI is installed: npm install -g @anthropic-ai/claude-code`, { level: 'error' });
        }
        if (exitCode === 0 && resultExitCode !== 0) {
          // A real CLI failure takes precedence over an earlier in-session tool failure.
          // A forced close is judged by the timeout/recovery logic (Issue #3015: same helper as the exit chunk).
          const exitVerdict = interpretClaudeExitCode({ code: resultExitCode, forceExitTriggered, resultCloseTimeoutFired: resultClose.state().timeoutFired, resultSuccessReceived });
          exitCode = exitVerdict.exitCode;
          if (exitVerdict.failed) commandFailed = true;
          await log(exitVerdict.ignored ? `ℹ️ ${exitVerdict.reason} (Issue #3015)` : `⚠️ Updated exit code from command result: ${resultExitCode}`, { verbose: true });
        }
      }
      // Issue #1472: Flush remaining queued comments, log diagnostic summary, warn on zero events
      if (interactiveHandler) {
        if (!interactiveHandler._firstEventLogged) {
          await log('⚠️ Interactive mode: No events received from Claude CLI — zero comments posted (Issue #1472)', { level: 'warning' });
        }
        try {
          await interactiveHandler.flush();
        } catch (flushError) {
          await log(`⚠️ Interactive mode flush error: ${flushError.message}`, { verbose: true });
        }
        const handlerState = interactiveHandler.getState();
        const durationMin = ((Date.now() - handlerState.startTime) / 60000).toFixed(1);
        const { eventsProcessed: ep, commentsAttempted: ca, commentsPosted: cp, commentsFailed: cf, editsAttempted: ea, editsSucceeded: es, editsFailed: ef, commentQueue: cq } = handlerState;
        await log(`🔌 Interactive mode summary: ${ep} events processed, ${ca} comments attempted, ${cp} posted, ${cf} failed, ${ea} edits attempted, ${es} succeeded, ${ef} failed, ${cq.length} still queued, duration ${durationMin}m`);
        if (handlerState.eventsProcessed > 0 && handlerState.commentsPosted === 0) {
          await log(`⚠️ Interactive mode: Events were received (${handlerState.eventsProcessed}) but zero comments were posted — check GitHub API connectivity and PR access (${handlerState.commentsFailed} failures)`, { level: 'warning' });
        }
      }

      // Issue #817: Stop bidirectional mode monitoring and collect queued feedback
      queuedFeedback = await finalizeAttemptInput();
      const baseBranchIntervention = baseBranchCommandIntervention.getIntervention();
      if (baseBranchIntervention && !subscriptionError && !baseBranchCommandIntervention.wasSent()) {
        if ((sessionId || argv.resume) && baseBranchInterventionResumeCount < 1) {
          argv.resume = sessionId || argv.resume;
          baseBranchInterventionPrompt = baseBranchIntervention.message;
          baseBranchInterventionResumeCount++;
          await log('\n🔄 Resuming Claude with requested base-branch correction prompt...');
          return await executeWithRetry();
        }

        return {
          success: false,
          sessionId,
          limitReached,
          limitResetTime,
          limitTimezone,
          messageCount,
          toolUseCount,
          errorDuringExecution,
          anthropicTotalCostUSD,
          resultSummary,
          errorInfo: {
            message: baseBranchIntervention.message,
            violation: baseBranchIntervention.violation,
          },
          queuedFeedback,
        };
      }
      if (subscriptionError && !resultSuccessReceived) commandFailed = true;
      if (shouldFailClaudeStreamWithoutResult({ commandFailed, streamingInput, resultEventReceived })) {
        commandFailed = true;
        lastMessage = buildMissingClaudeResultMessage({ lastToolResultError, lastMessage, lastBenignToolResultError });
        await log(`\n\n❌ Command failed: ${lastMessage}`, { level: 'error' });
      }
      // Issue #2301: an incomplete print-mode turn is checked first. Its last tool results are the
      // cancellation artifacts of the background-task sweep, not the verdict of finished work.
      const printTurnState = printTurn.snapshot();
      const turnCompletion = assessClaudeTurnCompletion({ resultEvent: streamingInput ? null : printTurnState.resultEvent, stoppedTaskCount: printTurnState.stoppedTaskCount, ceilingSeconds: printTurnState.ceilingSeconds, recoveryAttempts: incompleteTurnRecoveryAttempts, maxRecoveryAttempts: claudeCode.incompleteTurnMaxResumes, sessionId: sessionId || argv.resume, solverStopped: resultClose.state().stoppedWithBackgroundTasks });
      if (subagentToolResultErrorCount > 0) await log(`ℹ️ ${subagentToolResultErrorCount} subagent tool result error(s) were handled inside subagents and do not decide this session's result`, { verbose: true });
      if (turnCompletion.cancelledTasks > 0 || postResultCancelledToolResultCount > 0) {
        await log(`⚠️ ${turnCompletion.cause}: ${turnCompletion.cancelledTasks} task(s) [${printTurnState.stoppedTaskIds.join(', ')}], ${postResultCancelledToolResultCount} synthetic tool result(s), ${printTurnState.resultCount} result event(s)`, { verbose: true });
      }
      if (turnCompletion.shouldResume && !commandFailed && exitCode === 0) {
        incompleteTurnRecoveryAttempts++;
        argv.resume = turnCompletion.sessionId;
        incompleteTurnPrompt = buildIncompleteTurnContinuationPrompt({ cause: turnCompletion.cause, ceilingSeconds: printTurnState.ceilingSeconds, stoppedTasks: printTurnState.stoppedTasks });
        // Silent auto-resume: logged only, no PR comment or user notification.
        await log(`\n🔄 Resuming Claude session ${argv.resume} (${incompleteTurnRecoveryAttempts}/${claudeCode.incompleteTurnMaxResumes}): ${turnCompletion.cause} (${turnCompletion.cancelledTasks} task(s), issue #2301).`);
        return await executeWithRetry();
      }
      if (turnCompletion.incomplete && !commandFailed) {
        commandFailed = true;
        errorDuringExecution = true;
        lastMessage = `${turnCompletion.cause}; ${turnCompletion.cancelledTasks} task(s) were unfinished and automatic same-session continuation was exhausted`;
        await log(`\n\n❌ Command failed: ${lastMessage}`, { level: 'error' });
      }
      // Issue #2263: Formal AI correctly surfaced `javac`'s non-zero result,
      // then Claude's stream ended with a provider-level success envelope. A
      // diagnostic-rich failed final tool result means verification did not
      // succeed regardless of that envelope. Earlier failures remain harmless
      // when a later success supersedes them, and issue #2160's bare self-handled
      // exit statuses remain benign (updateTerminalToolResult).
      if (!commandFailed && !errorDuringExecution && exitCode === 0 && !turnCompletion.incomplete && resultSuccessReceived && terminalToolResult.failed && !terminalToolResult.benign) {
        commandFailed = true;
        errorDuringExecution = true;
        lastMessage = describeFinalToolResultFailure(terminalToolResult); // Issue #3922: short headline; full output below
        await log(`\n\n❌ Command failed: ${lastMessage}\n${formatFinalToolResultOutput(terminalToolResult)}`, { level: 'error' });
      } else if (!commandFailed && resultSuccessReceived && terminalToolResult.failed && terminalToolResult.benign) await log(describeBenignFinalToolResult(terminalToolResult)); // Issue #3922
      // Issue #2247 (H4/H10): the loop is the reason the session ended, so it is what
      // gets reported. Without this the Kotlin run was filed as `Prompt is too long`,
      // which described the consequence and hid the cause.
      if (repeatedToolCallFailure) {
        commandFailed = true;
        lastMessage = repeatedToolCallFailure.reason;
        await log(`\n\n❌ Command failed: ${lastMessage}`, { level: 'error' });
      }
      // Issue #2247 (H10): the breaker only trips on its own limit, and it can be raised or
      // switched off (off by default since #2395). When a session fails without tripping
      // it, the call it kept failing is still the most useful thing to report.
      const dominantToolCallFailure = repeatedToolCallFailure ? null : repeatedToolCallBreaker.dominantFailure();
      if (dominantToolCallFailure) {
        await log(`🔁 Repeated failing tool call in this session: ${dominantToolCallFailure.tool} x${dominantToolCallFailure.count}`, { verbose: true });
      }
      // Issues #3015/#3570/#3759: cross-check terminal evidence without publishing a work summary as an error.
      let crossCheckedLimit, retryAuth; // Issue #4053: retryAuth = unconfirmed auth failure being re-checked
      if (commandFailed) ({ lastMessage, limitReached, subscriptionError, crossCheckedLimit, retryAuth } = await resolveClaudeFailureEvidence({ lastMessage, limitReached, subscriptionError, exitCode, resultSuccessReceived, resultSummary, evidence: usageLimitEvidence, tempDir, sessionId, log, authFailureRetry, argv, waitForRetryDelay }));
      if (retryAuth) return await executeWithRetry();
      const retryableLastError = classifyRetryableError(lastMessage);
      // Issue #1834: Corrupted extended-thinking blocks → try to resume the session first, then fall
      // back to a fresh restart (PR #1835 feedback). When both caps are reached, tryThinkingBlockRecovery
      // logs the failure and returns false; we fall through to the normal commandFailed return below
      // (the 400 is not a transient pattern, so it is not retried).
      if (commandFailed && !subscriptionError && retryableLastError.requiresFreshSession && (await tryThinkingBlockRecovery({ classified: retryableLastError, source: 'result', sessionId }))) {
        beginAnthropicCostScope({ resume: argv.resume, previousAnthropicCost: argv.previousAnthropicCost });
        return await executeWithRetry();
      }
      // Issues #1331, #1353, #1472/#1475: Unified transient error retry (exponential backoff, session preservation)
      const isTransientError = isStartupTimeout || isActivityTimeout || isOverloadError || isInternalServerError || is503Error || isRequestTimeout || isRateLimitError || retryableLastError.isRetryable || (lastMessage.includes('API Error: 500') && (lastMessage.includes('Overloaded') || lastMessage.includes('Internal server error'))) || (lastMessage.includes('API Error: 529') && (lastMessage.includes('overloaded_error') || lastMessage.includes('Overloaded'))) || (lastMessage.includes('api_error') && lastMessage.includes('Overloaded')) || (lastMessage.includes('overloaded_error') && lastMessage.includes('Overloaded')) || lastMessage.includes('API Error: 503') || (lastMessage.includes('503') && (lastMessage.includes('upstream connect error') || lastMessage.includes('remote connection failure'))) || lastMessage === 'Request timed out' || lastMessage.includes('Request timed out');
      // Issue #2169: a run that ended in a *successful* result event must never be retried.
      // `lastMessage` holds the agent's own last text, so any prose that merely looks like an API
      // error ("PR #524", "API Error: 503" quoted while working on an issue about it) used to flip
      // `isTransientError` on and send a finished session into the retry loop. In the reported run
      // all 11 attempts succeeded and were retried anyway, burning 3 h 54 min before the process
      // exited 1 with the summary text presented as the error.
      const runProducedSuccess = resultSuccessReceived && !commandFailed && !errorDuringExecution && exitCode === 0;
      if (runProducedSuccess && isTransientError) {
        await log(`🔍 Transient-error pattern seen in a successful run — not retrying (Issue #2169). Pattern: ${retryableLastError.label || 'flagged by stream detector'}; last message: ${JSON.stringify(lastMessage.substring(0, 200))}`, { verbose: true });
        await log(`   Classification evidence: ${describeClassificationEvidence(lastMessage, retryableLastError.label)}`, { verbose: true });
      }
      // Account/subscription blocks supersede stale transient flags (#2161, #2687).
      if (!runProducedSuccess && isTransientError && !subscriptionError && !limitReached) {
        const isTimeoutRetry = isStartupTimeout || isActivityTimeout;
        // Issue #2169: stream timeouts keep a short cap; API waits use the outage budget.
        const maxRetries = isTimeoutRetry ? retryLimits.maxStreamTimeoutRetries : isRequestTimeout ? retryLimits.maxRequestTimeoutRetries : retryLimits.maxTransientErrorRetries;
        const initialDelay = isTimeoutRetry ? 30000 : isRequestTimeout ? retryLimits.initialRequestTimeoutDelayMs : retryLimits.initialTransientErrorDelayMs;
        const maxDelay = isTimeoutRetry ? 120000 : isRequestTimeout ? retryLimits.maxRequestTimeoutDelayMs : retryLimits.maxTransientErrorDelayMs;
        const minDelay = isTimeoutRetry ? 0 : retryLimits.minTransientErrorDelayMs;
        const retryDecision = transientRetryBudget.evaluate({ network: retryableLastError.network, retryCount, maxRetries, initialDelayMs: initialDelay, maxDelayMs: maxDelay, minDelayMs: minDelay });
        // Issue #1437: Fail fast when API signals x-should-retry: false AND session made no progress
        const isStuckRetry = apiMarkedNotRetryable && retryCount >= retryLimits.maxNotRetryableAttempts && resultNumTurns <= 1;
        if (isStuckRetry) {
          await log(`\n\n❌ API explicitly marked error as not retryable (x-should-retry: false) and session made no progress (num_turns=${resultNumTurns}) after ${retryCount} attempt(s)`, { level: 'error' });
          await log(`   This error is not recoverable. Failing fast to avoid a stuck retry loop (Issue #1437).`, { level: 'error' });
          await log(`   Check https://status.anthropic.com/ for API status.`, { level: 'error' });
          // Issue #1886: fold captured cost so a cross-process resume's carried-forward cost is not dropped here.
          seedCumulativeAnthropicCost(argv.previousAnthropicCost);
          const cumulativeAnthropicCostUSDOnStuckRetry = addAnthropicRunCost(anthropicTotalCostUSD ?? anthropicCostFromAnyResult);
          return {
            success: false,
            sessionId,
            limitReached: false,
            limitResetTime: null,
            limitTimezone: null,
            messageCount,
            toolUseCount,
            is503Error,
            anthropicTotalCostUSD: cumulativeAnthropicCostUSDOnStuckRetry, // Issue #1104/#1886
            resultSummary,
            // Issue #1845/#1941: surface the actual error, rejecting meaningless fragments (e.g. a lone "}")
            errorInfo: { message: buildToolErrorMessage({ lastMessage: lastMessage === assistantProgress ? null : lastMessage, exitCode, fallback: 'API explicitly marked error as not retryable', toolLabel: 'Claude' }), exitCode },
            subscriptionError, // Issue #2161
            queuedFeedback, // Issue #817: Bidirectional mode feedback
          };
        }
        if (retryDecision.allowed) {
          transientRetryBudget.grant();
          // Activity timeout preserves session (work was started), startup timeout does not (no session created)
          if (!isStartupTimeout && sessionId && !argv.resume) argv.resume = sessionId;
          // Issue #2037: retry same model on capacity errors before falling back; a switch retries fast.
          const retryPlan = await prepareRetryAfterError({ tool: 'claude', argv, log, actualModel: getLatestObservedModelFor(argv.model), errorMessage: retryableLastError.message || lastMessage, retryCount, initialDelayMs: initialDelay, maxDelayMs: maxDelay, minDelayMs: minDelay });
          const delay = retryPlan.delay;
          const errorLabel = isStartupTimeout ? 'Stream startup timeout (Issue #1472/#1475)' : isActivityTimeout ? 'Stream activity timeout (Issue #1472)' : isRequestTimeout ? 'Request timeout' : retryableLastError.label || (isOverloadError || (lastMessage.includes('API Error: 500') && lastMessage.includes('Overloaded')) || (lastMessage.includes('API Error: 529') && lastMessage.includes('Overloaded')) ? `API overload (${lastMessage.includes('529') ? '529' : '500'})` : isInternalServerError || lastMessage.includes('Internal server error') ? 'Internal server error (500)' : isRateLimitError ? 'Server rate limited (429)' : '503 network error');
          const notRetryableHint = apiMarkedNotRetryable ? ' (API says not retryable — will stop early if no progress)' : '';
          const delayLabel = delay >= 60000 ? `${Math.round(delay / 60000)} min` : `${Math.round(delay / 1000)}s`;
          const retryMode = argv.resume ? ' (resume requested)' : ' (fresh start)';
          await log(`\n⚠️ ${errorLabel} detected. Retry ${retryCount + 1} in ${delayLabel}${retryMode}${notRetryableHint} (${transientRetryBudget.describeProgress()})...`, { level: 'warning' });
          await log(`   Error: ${isStartupTimeout ? `No output from Claude CLI within ${timeouts.streamStartupMs / 1000}s` : isActivityTimeout ? `No output for ${timeouts.streamActivityMs / 1000}s after previous activity` : lastMessage.substring(0, 200)}`, { verbose: true });
          // Issue #2169: the 200-character excerpt above hid the token that actually triggered the
          // classifier in the reported run, so also log where every status-looking token sits.
          await log(`   Classification evidence: ${describeClassificationEvidence(retryableLastError.message || lastMessage, errorLabel)}`, { verbose: true });
          // Issue #1510: Post PR comment when force-killing and auto-resuming so reviewers can follow the session lifecycle
          if ((isActivityTimeout || isStartupTimeout) && owner && repo && prNumber && $) {
            try {
              const timeoutType = isActivityTimeout ? 'activity' : 'startup';
              // Issue #2492: describe the retry that will actually run (argv.resume is set above only when a session id exists).
              const commentBody = buildSessionForceKilledComment({ timeoutType, silentSeconds: isActivityTimeout ? timeouts.streamActivityMs / 1000 : timeouts.streamStartupMs / 1000, attempt: `${retryCount + 1}/${maxRetries}`, delayLabel, resumeSessionId: isStartupTimeout ? null : argv.resume || null });
              const posted = await postTrackedComment({ $, owner, repo, targetNumber: prNumber, body: commentBody });
              await log(posted.ok ? `   Posted force-kill notification to PR #${prNumber}${posted.commentId ? ` (id=${posted.commentId})` : ''}` : `   Warning: Could not post force-kill comment to PR: ${posted.stderr?.toString() || 'unknown error'}`, { verbose: true });
            } catch (commentError) {
              await log(`   Warning: Could not post force-kill comment to PR: ${commentError.message}`, { verbose: true });
            }
          }
          await waitForRetryDelay(delay, log);
          await log('\n🔄 Retrying now...');
          retryCount++;
          return await executeWithRetry();
        } else {
          // Issue #2169: report *why* we stopped — count backstop vs 12-hour budget — and how long
          // the run actually spent retrying, so an exhausted window is diagnosable from one line.
          const exhaustionReason = transientRetryBudget.describeExhaustion(retryDecision);
          await log(`\n\n❌ Transient API error persisted: ${exhaustionReason}\n   Please try again later or check https://status.anthropic.com/\n   Raise HIVE_MIND_TRANSIENT_ERROR_RETRY_BUDGET_MS to keep retrying for longer.`, { level: 'error' });
          // Issue #1886: fold captured cost so the carried-forward cost survives this retries-exhausted path.
          seedCumulativeAnthropicCost(argv.previousAnthropicCost);
          const cumulativeAnthropicCostUSDOnRetriesExhausted = addAnthropicRunCost(anthropicTotalCostUSD ?? anthropicCostFromAnyResult);
          return {
            success: false,
            sessionId,
            limitReached: false,
            limitResetTime: null,
            limitTimezone: null,
            messageCount,
            toolUseCount,
            is503Error, // preserve for callers that check this
            anthropicTotalCostUSD: cumulativeAnthropicCostUSDOnRetriesExhausted, // Issue #1104/#1886: Include cumulative cost even on failure
            resultSummary, // Issue #1263: Include result summary
            // Issue #1845/#1941: surface the actual error, rejecting meaningless fragments (e.g. a lone "}")
            errorInfo: { message: buildToolErrorMessage({ lastMessage: lastMessage === assistantProgress ? null : lastMessage, exitCode, fallback: `Transient API error persisted: ${transientRetryBudget.describeExhaustion(retryDecision)}`, toolLabel: 'Claude' }), exitCode },
            subscriptionError, // Issue #2161
            queuedFeedback, // Issue #817: Bidirectional mode feedback
          };
        }
      }
      if (commandFailed) {
        // A terminal account block supersedes stale quota evidence (issue #3759).
        const limitInfo = subscriptionError ? { isUsageLimit: false } : crossCheckedLimit?.isUsageLimit ? crossCheckedLimit : detectUsageLimit(lastMessage);
        if (limitInfo.isUsageLimit) {
          limitReached = true;
          limitResetTime = limitInfo.resetTime;
          limitTimezone = limitInfo.timezone;
          const hasSession = tempDir && sessionId;
          // Issue #942: include all 3 resume options (interactive/autonomous/solve).
          const messageLines = formatUsageLimitMessage({
            tool: 'Anthropic Claude Code',
            resetTime: limitInfo.resetTime,
            sessionId,
            interactiveResumeCommand: hasSession ? buildClaudeResumeCommand({ tempDir, sessionId, model: argv.model }) : null,
            autonomousResumeCommand: hasSession ? buildClaudeAutonomousResumeCommand({ tempDir, sessionId, model: argv.model }) : null,
            solveResumeCommand: hasSession && resumeTarget(argv) ? buildSolveResumeCommand({ issueUrl: resumeTarget(argv), sessionId, tool: argv.tool || 'claude', model: argv.model, fallbackModel: argv.fallbackModel, tempDir, extraArgs: argv._solveResumeExtraArgs }) : null,
          });
          for (const line of messageLines) await log(line, { level: 'warning' });
        } else if (lastMessage.includes('context_length_exceeded')) {
          await log('\n\n❌ Context length exceeded. Try with a smaller issue or split the work.', { level: 'error' });
        } else {
          await log(exitCode === 0 ? `\n\n❌ Claude session failed (the CLI itself exited with code 0): ${String(lastMessage).slice(0, 300)}` : `\n\n❌ Claude command failed with exit code ${describeExitCode(exitCode)}`, { level: 'error' });
          if (!subscriptionError && sessionId && !argv.resume && tempDir) {
            await log(`📌 Session ID: ${sessionId}`);
          }
        }
      }
      // Issue #1354: Detect silent failures (no messages + stderr errors, skip if result confirmed success)
      if (!commandFailed && !resultSuccessReceived && stderrErrors.length > 0 && messageCount === 0 && toolUseCount === 0) {
        commandFailed = true;
        const errorsPreview = stderrErrors
          .slice(0, 5)
          .map(e => `   ${e.substring(0, 200)}`)
          .join('\n');
        await log(`\n\n❌ Command failed: No messages processed and errors detected in stderr\nStderr errors:\n${errorsPreview}`, { level: 'error' });
      }
      if (commandFailed) {
        // Take resource snapshot after failure
        const resourcesAfter = await getResourceSnapshot();
        await log('\n📈 System resources after execution:', { verbose: true });
        await log(`   Memory: ${resourcesAfter.memory.split('\n')[1]}`, { verbose: true });
        await log(`   Load: ${resourcesAfter.load}`, { verbose: true });
        if (!subscriptionError) await showAdapterResume(sessionId, tempDir, claudePath, argv.model, log, argv);
        const resumableSessionId = subscriptionError && (await hasClaudeResumeState({ tempDir, sessionId, env: routerGuardEnv })) ? sessionId : null;
        // Issue #1886: on failure (usually a usage-limit hit → auto-resume) fold
        // the captured cost into the cumulative total so autoContinueWhenLimitResets
        // carries it forward. A limit hit ends as is_error → fall back to the
        // non-success result cost.
        seedCumulativeAnthropicCost(argv.previousAnthropicCost);
        const cumulativeAnthropicCostUSDOnFailure = addAnthropicRunCost(anthropicTotalCostUSD ?? anthropicCostFromAnyResult);
        return {
          success: false,
          sessionId,
          limitReached,
          limitResetTime,
          limitTimezone,
          messageCount,
          toolUseCount,
          errorDuringExecution,
          anthropicTotalCostUSD: cumulativeAnthropicCostUSDOnFailure, // Issue #1104/#1886: cumulative cost even on failure
          resultSummary, // Issue #1263: Include result summary
          // Issue #1845: surface the core error (e.g. "API Error: Output blocked by content filtering policy").
          // Issue #1941: a lone "}" fragment at interrupt time must not become "CLAUDE execution failed with }".
          // Issue #2247 (H10): classify from the tool-call history before falling back to the
          // provider's error string. When the breaker itself tripped, `lastMessage` already holds
          // the loop; otherwise the history is consulted here so a session that died of
          // `Prompt is too long` still names the call that filled the context. The explanation is
          // built at the reporting boundary rather than by mutating `lastMessage`, because the
          // transient-error classifier above compares that string exactly (`Request timed out`).
          errorInfo: { message: explainFailureWithToolHistory({ message: buildToolErrorMessage({ lastMessage: lastMessage === assistantProgress ? null : lastMessage, exitCode, fallback: `Claude command failed with exit code ${describeExitCode(exitCode)}`, toolLabel: 'Claude' }), dominant: dominantToolCallFailure }), exitCode, repeatedToolCall: repeatedToolCallFailure || dominantToolCallFailure }, // Issue #2247 (H4/H10)
          subscriptionError,
          resumableSessionId,
          queuedFeedback, // Issue #817: Bidirectional mode feedback
        };
      }
      // Issue #1088/#1351: Log execution result status
      if (exitCode === 130) {
        await log('\n\n⚠️ Claude command interrupted (CTRL+C)');
      } else if (errorDuringExecution) {
        await log('\n\n⚠️ Claude command finished with errors');
      } else {
        await log('\n\n✅ Claude command completed');
      }
      await log(`📊 Total messages: ${messageCount}, Tool uses: ${toolUseCount}`);
      // Calculate and display total token usage from session JSONL file.
      // Extracted to lib/agents/claude/runtime/budget-stats.mjs to keep this file under the line limit (Issue #1834).
      // Issue #1886: the JSONL spans every resume iteration but each result
      // event's total_cost_usd covers only this process; seed the carried-forward
      // cost + add this process's so the cumulative total shares the JSONL scope.
      seedCumulativeAnthropicCost(argv.previousAnthropicCost);
      const cumulativeAnthropicCostUSD = addAnthropicRunCost(anthropicTotalCostUSD);
      const previousAnthropicCostUSD = cumulativeAnthropicCostUSD - (anthropicTotalCostUSD || 0);
      await displaySessionTokenUsage({ sessionId, tempDir, resultModelUsage, anthropicTotalCostUSD: cumulativeAnthropicCostUSD, previousAnthropicCostUSD, argv, log });
      await showAdapterResume(sessionId, tempDir, claudePath, argv.model, log, argv);
      return {
        success: true,
        sessionId,
        limitReached,
        limitResetTime,
        limitTimezone,
        messageCount,
        toolUseCount,
        anthropicTotalCostUSD: cumulativeAnthropicCostUSD, // Issue #1104/#1886: cumulative Anthropic cost across resume iterations
        errorDuringExecution, // Issue #1088: Track if error_during_execution subtype occurred
        resultSummary, // Issue #1263: Include result summary for --attach-solution-summary
        resultModelUsage, // Issue #1454
        streamTokenUsage: streamTokenUsage.eventCount > 0 ? streamTokenUsage : null, // Issue #1491
        subAgentCalls: subAgentCalls.length > 0 ? subAgentCalls : null, // Issue #1590
        queuedFeedback, // Issue #817: Bidirectional mode feedback
      };
    } catch (error) {
      const routerError = (await routerStream?.close({ cancel: true })) || resolveRouterAuthenticationError(error, { tool: argv.tool || 'claude', env: routerGuardEnv, cwd: tempDir });
      clearAttemptTimeouts();
      await finalizeAttemptInput().catch(() => {});
      if (routerError) return { success: false, sessionId, routerAuthViolation: routerError.routerAuthViolation, errorInfo: { message: routerError.message } };
      reportError(error, {
        context: 'execute_claude',
        command: params.command,
        claudePath: params.claudePath,
        operation: 'run_claude_command',
      });
      const errorStr = error.message || error.toString();
      const observedAccessError = preferClaudeAccessError(subscriptionError, detectSubscriptionError({ tool: 'claude', message: errorStr }));
      const organizationHold = observedAccessError?.kind === SUBSCRIPTION_ERROR_KINDS.ORGANIZATION_ON_HOLD ? observedAccessError : null;
      if (organizationHold) await log(formatSubscriptionDetectionLine(organizationHold));
      const retryableException = classifyRetryableError(errorStr);
      // Issue #1834: Corrupted extended-thinking blocks surfaced as a thrown exception. Same recovery
      // as the streamed-result path: resume the session first, then fall back to a fresh restart.
      if (!organizationHold && retryableException.requiresFreshSession && (await tryThinkingBlockRecovery({ classified: retryableException, source: 'exception', sessionId }))) {
        beginAnthropicCostScope({ resume: argv.resume, previousAnthropicCost: argv.previousAnthropicCost });
        retryCount++;
        return await executeWithRetry();
      }
      // Issue #1331: Unified handler for all transient API errors in exception block
      // Issue #1353: Also handle "Request timed out" in exception block
      const isTimeoutException = errorStr === 'Request timed out' || errorStr.includes('Request timed out');
      const isTransientException = isTimeoutException || retryableException.isRetryable;
      if (!organizationHold && isTransientException) {
        // Issue #1353: Use timeout-specific backoff for request timeouts
        const maxRetries = isTimeoutException ? retryLimits.maxRequestTimeoutRetries : retryLimits.maxTransientErrorRetries;
        const initialDelay = isTimeoutException ? retryLimits.initialRequestTimeoutDelayMs : retryLimits.initialTransientErrorDelayMs;
        const maxDelay = isTimeoutException ? retryLimits.maxRequestTimeoutDelayMs : retryLimits.maxTransientErrorDelayMs;
        // Issue #2169: the same 12-hour budget with a 3-minute floor governs the exception path.
        const minDelay = retryLimits.minTransientErrorDelayMs;
        const retryDecision = transientRetryBudget.evaluate({ network: retryableException.network, retryCount, maxRetries, initialDelayMs: initialDelay, maxDelayMs: maxDelay, minDelayMs: minDelay });
        if (retryDecision.allowed) {
          transientRetryBudget.grant();
          if (sessionId && !argv.resume) argv.resume = sessionId;
          // Issue #2037: retry same model on capacity errors before falling back; a switch retries fast.
          const retryPlan = await prepareRetryAfterError({ tool: 'claude', argv, log, actualModel: getLatestObservedModelFor(argv.model), errorMessage: errorStr, retryCount, initialDelayMs: initialDelay, maxDelayMs: maxDelay, minDelayMs: minDelay });
          const delay = retryPlan.delay;
          const errorLabel = isTimeoutException ? 'Request timeout' : retryableException.label || (errorStr.includes('Overloaded') ? `API overload (${errorStr.includes('529') ? '529' : '500'})` : errorStr.includes('Internal server error') ? 'Internal server error (500)' : '503 network error');
          const delayLabel = delay >= 60000 ? `${Math.round(delay / 60000)} min` : `${Math.round(delay / 1000)}s`;
          await log(`\n⚠️ ${errorLabel} in exception. Retry ${retryCount + 1} in ${delayLabel}${argv.resume ? ' (resume requested)' : ''} (${transientRetryBudget.describeProgress()})...`, { level: 'warning' });
          await waitForRetryDelay(delay, log);
          await log('\n🔄 Retrying now...');
          retryCount++;
          return await executeWithRetry();
        }
        await log(`\n⏹️ Stopped retrying: ${transientRetryBudget.describeExhaustion(retryDecision)}`, { level: 'warning' });
      }
      await log(`\n\n❌ Error executing Claude command: ${error.message}`, { level: 'error' });
      // Issue #1886: fold captured cost so the carried-forward cost survives this exception path too.
      seedCumulativeAnthropicCost(argv.previousAnthropicCost);
      const cumulativeAnthropicCostUSDOnException = addAnthropicRunCost(anthropicTotalCostUSD ?? anthropicCostFromAnyResult);
      return {
        success: false,
        sessionId,
        limitReached: !organizationHold && limitReached,
        limitResetTime: null,
        limitTimezone: null,
        messageCount,
        toolUseCount,
        anthropicTotalCostUSD: cumulativeAnthropicCostUSDOnException, // Issue #1104/#1886: Include cumulative cost even on failure
        resultSummary, // Issue #1263: Include result summary
        // Issue #1845: surface the actual exception message so callers can show it to users
        errorInfo: { message: organizationHold?.message || errorStr },
        subscriptionError: organizationHold,
        resumableSessionId: organizationHold && (await hasClaudeResumeState({ tempDir, sessionId, env: routerGuardEnv })) ? sessionId : null,
        queuedFeedback, // Issue #817: Bidirectional mode feedback
      };
    } finally {
      clearAttemptTimeouts();
      await finalizeAttemptInput().catch(() => {});
    }
  }; // End of executeWithRetry function
  const claudeResult =
    (await executeWithRetry()
      .finally(cleanupMcpFiles)
      .finally(() => claudeAttribution.finalize({ branchName }))) || {}; // Start with retry logic; attribution is finalized on every path (issue #3279)
  // Issue #2119, #3279: price by the model that answered (Formal AI: $0); a non-Anthropic model behind a non-Anthropic ANTHROPIC_BASE_URL loses Claude's Anthropic list price.
  const servedPricing = applyServedModelPricing({ tool: 'claude', model: argv.model, servedModels: Object.keys(claudeResult.resultModelUsage || {}), baseUrl: claudeBaseUrl, pricingInfo: claudeResult.pricingInfo ?? null, publicPricingEstimate: claudeResult.publicPricingEstimate ?? null, anthropicTotalCostUSD: claudeResult.anthropicTotalCostUSD ?? null, tokenUsage: claudeResult.streamTokenUsage ?? null, resultModelUsage: claudeResult.resultModelUsage ?? null });
  return { ...claudeResult, ...servedPricing };
};
// Export all functions as default object too
// prettier-ignore
export default { validateClaudeConnection, handleClaudeRuntimeSwitch, executeClaude, executeClaudeCommand, checkForUncommittedChanges, calculateSessionTokens, getClaudeVersion, setClaudeVersion, resolveThinkingSettings, checkModelVisionCapability };
