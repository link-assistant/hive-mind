#!/usr/bin/env node
import { withTaskMemory } from '../../prompts/task-memory.mjs';
import { commandOutput } from '../../runtime/errors/transient-errors.mjs';
import { runAutonomousTask } from '../../cli/tasks/autonomous-task.mjs';
import { buildGeolocationEnv, withGeolocationPolicy } from '../../prompts/geolocation-policy.mjs';
import { promptText } from '../../prompts/prompt-text.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';
import { assertRouterTaskAuthentication } from '../../router/auth-guard.mjs';
import { createRouterConnectionRunner, resolveRouterAuthenticationError, streamWithRouterAuthenticationGuard } from '../../router/command-stream.mjs';
import { admitNativeGeminiStorage } from '../gemini/storage-admission.mjs';
// Google Gemini CLI-related utility functions

// Check if use is already defined (when imported from solve.mjs)
// If not, fetch it (when running standalone)
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}

const { $: __rawDollar$ } = await use('command-stream');
// Issue #2168: retry transient git network failures (push/fetch/pull) the same
// way `gh` calls are retried, for every command run through this module's `$`.
const { wrapDollarWithGitRetry } = await import('../../git/retry.mjs');
const $ = wrapDollarWithGitRetry(__rawDollar$);

import { log, buildToolErrorMessage } from '../../../lib.mjs';
import { reportError } from '../../telemetry/sentry.mjs';
import { timeouts, retryLimits } from '../../config/config.mjs';
import { detectUsageLimit, formatUsageLimitMessage } from '../../limits/usage-limit.mjs';
import { buildSolveResumeCommand, resumeTarget } from '../../cli/solve/resume-command.mjs'; // Issue #942
const __geminiBuildSolveResumeCmd = (argv, sessionId, tempDir) => (sessionId && resumeTarget(argv) ? buildSolveResumeCommand({ issueUrl: resumeTarget(argv), sessionId, tool: 'gemini', model: argv.model, fallbackModel: argv.fallbackModel, tempDir, extraArgs: argv._solveResumeExtraArgs }) : null);
import { sanitizeObjectStrings } from '../../logging/sanitize/unicode-sanitization.mjs';
import { stringifyErrorValue } from '../../runtime/errors/error-text.mjs'; // Issue #2141
import { defaultModels, geminiModels } from '../../../models/index.mjs';
import { isPrepareOnly, logPreparedToolCommand, resolveFormalAiToolExecution } from '../../formal-ai/index.mjs';
import { servedModelPricingInfo } from '../../formal-ai/pricing.mjs'; // Issue #2119, #3279
import { checkPlaywrightMcpPackageAvailability } from '../../playwright/mcp.mjs';
import { classifyRetryableError, createTransientRetryBudget, prepareRetryAfterError, retryTransientFailure, waitWithCountdown } from './runtime/retry.mjs';
import { createRetryProgressObserver } from './runtime/retry-progress.mjs';
import { getCumulativeContextInputTokens, toTokenCount } from '../../prompts/context-fill.mjs';
import { stageAgentChanges, ensureAiToolScratchIgnored, filterAiToolScratchFromStatus } from '../ai-tool-scratch.mjs';
import { getTerminalEventCompletionHealth } from './runtime/run-health.mjs'; // Issue #1990
import { takeJsonRecords } from '../../runtime/json-stream.mjs'; // Issue #2119
import { createToolCallLoopGuard, resolveRepeatedToolCallLimit } from './runtime/call-loop-guard.mjs'; // Issue #2316, #2395
import { ensureGeminiFamilyMemoryDisabled, isAgentMemoryDisabled } from '../memory-policy.mjs'; // Issue #2178
import { ensureGeminiFamilyAuxiliaryDisabled, isAuxiliaryModelCallsDisabled } from '../auxiliary-model-calls-policy.mjs'; // Issue #2236
import { applyGeminiFamilyPricingTier } from '../../models/pricing-tier.mjs'; // Issue #2771
import { logFinalPrompts } from '../../logging/prompt-log.mjs';

const shellQuote = value => `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
const nativeStorageAdmission = Symbol('nativeGeminiStorageAdmission');

// Patterns gemini-cli prints to stdout/stderr when no JSONL event can be emitted.
// Issue #1809: validateNonInteractiveAuth in gemini-cli bypasses the structured
// stream-json error path; we surface those plain-text failures ourselves until
// the upstream fix lands. See docs/case-studies/issue-1809/upstream-issue-draft.md.
const GEMINI_PLAIN_TEXT_ERROR_PATTERNS = [
  { type: 'AuthenticationRequired', regex: /Please set an Auth method/i },
  { type: 'AuthenticationRequired', regex: /authentication (?:failed|required)/i },
  { type: 'AuthenticationRequired', regex: /invalid (?:api[_ ]?key|credentials)/i },
  { type: 'QuotaExceeded', regex: /quota (?:exceeded|reached)/i },
  { type: 'InvalidModel', regex: /(?:invalid|unknown) model/i },
  { type: 'InvalidArgument', regex: /Unknown (?:argument|option)/i },
  { type: 'FatalError', regex: /^Error:\s/m },
];

export const detectGeminiPlainTextError = text => {
  if (!text || typeof text !== 'string') return null;
  for (const { type, regex } of GEMINI_PLAIN_TEXT_ERROR_PATTERNS) {
    const match = text.match(regex);
    if (match) {
      const line = (text.split(/\r?\n/).find(l => regex.test(l)) || match[0]).trim();
      return { type, message: line };
    }
  }
  return null;
};

// Issue #1809: Build the gemini-cli argument list once so verbose mode, includes,
// sandbox, extensions and MCP allow-list can all be toggled by argv consistently.
// Returns an array suitable for tagged-template interpolation through command-stream.
export const buildGeminiArgs = (argv, mappedModel, options = {}) => {
  const { tempDir, workspaceTmpDir } = options;
  const args = ['--output-format', 'stream-json', '--model', mappedModel, '--approval-mode', 'yolo', '--skip-trust'];

  if (argv?.verbose) args.push('--debug');

  if (argv?.resume) {
    args.unshift('--resume', String(argv.resume));
  }

  const includeDirs = [];
  if (tempDir) includeDirs.push(tempDir);
  if (workspaceTmpDir && workspaceTmpDir !== tempDir) includeDirs.push(workspaceTmpDir);
  if (Array.isArray(argv?.geminiIncludeDirectories)) {
    for (const dir of argv.geminiIncludeDirectories) if (dir) includeDirs.push(String(dir));
  } else if (typeof argv?.geminiIncludeDirectories === 'string' && argv.geminiIncludeDirectories.trim()) {
    includeDirs.push(
      ...argv.geminiIncludeDirectories
        .split(',')
        .map(d => d.trim())
        .filter(Boolean)
    );
  }
  if (includeDirs.length > 0) {
    args.push('--include-directories', includeDirs.join(','));
  }

  if (argv?.geminiSandbox) args.push('--sandbox');

  const collectList = value => {
    if (!value) return [];
    if (Array.isArray(value)) return value.map(String).filter(Boolean);
    return String(value)
      .split(',')
      .map(v => v.trim())
      .filter(Boolean);
  };
  const extensions = collectList(argv?.geminiExtensions);
  if (extensions.length) args.push('--extensions', extensions.join(','));
  const allowedMcp = collectList(argv?.geminiAllowedMcpServers);
  if (allowedMcp.length) args.push('--allowed-mcp-server-names', allowedMcp.join(','));

  return args;
};

// Model mapping to translate aliases to full model IDs for Gemini.
// Issue #1473: Uses centralized geminiModels from models/index.mjs.
export const mapModelToId = model => {
  return geminiModels[model] || model;
};

const extractGeminiTextContent = value => {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(extractGeminiTextContent).filter(Boolean).join('\n');
  if (typeof value !== 'object') return '';

  if (typeof value.text === 'string') return value.text;
  if (typeof value.response === 'string') return value.response;
  if (typeof value.result === 'string') return value.result;
  if (typeof value.content === 'string') return value.content;
  if (value.content) return extractGeminiTextContent(value.content);
  if (value.message) return extractGeminiTextContent(value.message);
  if (value.parts) return extractGeminiTextContent(value.parts);
  if (value.delta) return extractGeminiTextContent(value.delta);
  return '';
};

const pickTokenValue = (...values) => {
  for (const value of values) {
    if (value !== undefined && value !== null) return toTokenCount(value);
  }
  return 0;
};

/**
 * Issue #2119: `--model formal-ai` is served by the local Link.Assistant model
 * server, so the session must not be attributed to Google.
 */
export const buildGeminiPricingInfo = mappedModel => {
  const servedPricing = servedModelPricingInfo(mappedModel); // Issue #3279: one registry keyed by the served model
  if (servedPricing) return servedPricing;
  return { modelId: mappedModel, modelName: mappedModel, provider: 'Google', totalCostUSD: null };
};

export const buildGeminiResultModelUsage = (modelId, stats = null) => {
  const modelStats = stats?.models && typeof stats.models === 'object' ? stats.models : null;
  if (modelStats) {
    const usage = {};
    for (const [id, data] of Object.entries(modelStats)) {
      const tokens = data?.tokens || {};
      const inputTokens = pickTokenValue(tokens.input, tokens.prompt);
      const cacheCreationTokens = pickTokenValue(tokens.cacheWrite, tokens.cache_write, tokens.cacheCreationTokens);
      const cacheReadTokens = pickTokenValue(tokens.cacheRead, tokens.cache_read, tokens.cacheReadTokens);
      const outputTokens = pickTokenValue(tokens.output, tokens.completion);
      const contextLimit = pickTokenValue(tokens.contextLimit, tokens.context_limit, data?.contextLimit, data?.limit?.context);
      const outputLimit = pickTokenValue(tokens.outputLimit, tokens.output_limit, data?.outputLimit, data?.limit?.output);
      usage[id] = {
        inputTokens,
        cacheCreationTokens,
        cacheReadTokens,
        outputTokens,
        modelName: data?.name || id,
        modelInfo: contextLimit || outputLimit ? { limit: { context: contextLimit || null, output: outputLimit || null } } : null,
        contextFillInputTokens: getCumulativeContextInputTokens({ inputTokens, cacheCreationTokens }),
        peakContextUsage: pickTokenValue(tokens.total),
        costUSD: null,
      };
    }
    if (Object.keys(usage).length > 0) return usage;
  }

  if (!modelId || modelId === 'auto') return null;
  return {
    [modelId]: {
      inputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      modelName: modelId,
      modelInfo: null,
      peakContextUsage: 0,
      costUSD: null,
    },
  };
};

const applyGeminiJsonEvent = (event, nextState, modelId = null) => {
  const data = sanitizeObjectStrings(event);
  if (!data || typeof data !== 'object') return;

  const type = String(data.type || data.event || data.kind || 'json');
  nextState.eventCounts[type] = (nextState.eventCounts[type] || 0) + 1;

  const emittedSessionId = data.sessionId || data.session_id || data.session?.id || data.chat?.id || null;
  if (emittedSessionId) {
    nextState.sessionId = emittedSessionId;
  }

  if (type.includes('message') || data.message || data.response || data.content || data.text) {
    nextState.messageCount++;
  }

  if (type.includes('tool') || data.toolCall || data.tool_call || data.functionCall || data.function_call) {
    nextState.toolUseCount++;
  }

  const text = extractGeminiTextContent(data);
  if (text) {
    nextState.resultSummary = text;
  }

  if (data.error) {
    // Issue #2141: prefer readable text over a raw JSON dump of the payload.
    nextState.errorMessages.push(extractGeminiTextContent(data.error) || stringifyErrorValue(data.error, { fallback: JSON.stringify(data.error) }));
  } else if (type.toLowerCase().includes('error')) {
    nextState.errorMessages.push(text || JSON.stringify(data));
  }

  const usage = buildGeminiResultModelUsage(modelId, data.stats || data.usage || null);
  if (usage) {
    nextState.resultModelUsage = usage;
  }
};

export const parseGeminiJsonOutput = (output, state = {}, modelId = null, { onEvent = null } = {}) => {
  const nextState = {
    messageCount: state.messageCount || 0,
    toolUseCount: state.toolUseCount || 0,
    resultSummary: state.resultSummary || '',
    sessionId: state.sessionId || null,
    errorMessages: [...(state.errorMessages || [])],
    eventCounts: { ...(state.eventCounts || {}) },
    resultModelUsage: state.resultModelUsage || null,
    partialLine: state.partialLine || '',
  };

  // Issue #2119: frame the stream by balanced JSON values instead of by lines.
  // `formal-ai with gemini` emits pretty-printed, multi-line records, so every
  // line failed to parse and every event - including the token usage - was
  // dropped. Scanning for balanced values also covers records concatenated
  // without a separator and records split across two process chunks.
  const { records, rest } = takeJsonRecords(`${nextState.partialLine}${String(output ?? '')}`);
  nextState.partialLine = rest;

  for (const record of records) {
    for (const event of Array.isArray(record) ? record : [record]) {
      applyGeminiJsonEvent(event, nextState, modelId);
      onEvent?.(event);
    }
  }

  return nextState;
};

// Function to validate Gemini CLI connection
export const validateGeminiConnection = async (model = defaultModels.gemini, { useRouter = false } = {}) => {
  const guardEnv = () => ({ ...process.env, ...(useRouter === true ? { HIVE_MIND_USE_ROUTER: '1' } : {}) });
  let connectionEnv = guardEnv();
  assertRouterTaskAuthentication({ tool: 'gemini', env: connectionEnv });
  const mappedModel = mapModelToId(model);
  const geminiPath = process.env.GEMINI_PATH || 'gemini';
  const initialStorage = await admitNativeGeminiStorage({ env: connectionEnv, command: geminiPath, useRouter });
  const runConnection = createRouterConnectionRunner({ $, tool: 'gemini', useRouter, log, env: () => ({ ...(initialStorage ? connectionEnv : process.env), ...buildGeolocationEnv() }) });
  const admittedCommand = async () => {
    const env = guardEnv();
    assertRouterTaskAuthentication({ tool: 'gemini', env });
    const current = await admitNativeGeminiStorage({ env, command: geminiPath, useRouter, expected: initialStorage });
    connectionEnv = { ...env, ...current?.env };
    return current?.command || geminiPath;
  };

  try {
    await log('🔍 Validating Gemini CLI connection...');

    try {
      const command = await admittedCommand();
      const versionResult = await runConnection`timeout ${Math.floor(timeouts.geminiCli / 1000)} ${command} --version`;
      if (versionResult.code === 0) {
        const version = versionResult.stdout?.toString().trim();
        await log(`📦 Gemini CLI version: ${version}`);
      }
    } catch (versionError) {
      if (versionError.routerAuthViolation || versionError.code === 'NATIVE_GEMINI_STORAGE_VIOLATION') throw versionError;
      await log(`⚠️  Gemini CLI version check failed (${versionError.code}), proceeding with connection test...`);
    }

    const command = await admittedCommand();
    const testResult = await runConnection`printf %s ${promptText('prompt.templates.connection.greeting', {}, { locale: 'en' })} | timeout ${Math.floor(timeouts.geminiCli / 1000)} ${command} --prompt ${promptText('prompt.templates.connection.gemini')} --output-format json --model ${mappedModel}`;
    const stdout = testResult.stdout?.toString() || '';
    const stderr = testResult.stderr?.toString() || '';
    const combinedOutput = `${stdout}\n${stderr}`;

    if (testResult.code !== 0) {
      await log(`❌ Gemini CLI validation failed with exit code ${testResult.code}`, { level: 'error' });
      if (stderr) await log(`   Error: ${stderr.trim()}`, { level: 'error' });

      if (/auth|login|credential/i.test(combinedOutput)) {
        await log('   💡 Please authenticate or configure Gemini CLI credentials.', { level: 'error' });
      }
      if (/project/i.test(combinedOutput)) {
        await log('   💡 Please set GOOGLE_CLOUD_PROJECT if your Gemini CLI setup requires it.', { level: 'error' });
      }
      return false;
    }

    const parsed = parseGeminiJsonOutput(stdout, {}, mappedModel);
    if (parsed.errorMessages.length > 0) {
      await log(`❌ Gemini CLI validation returned an error: ${parsed.errorMessages.join('; ')}`, { level: 'error' });
      return false;
    }

    await log('✅ Gemini CLI connection validated successfully');
    return true;
  } catch (error) {
    if (error.routerAuthViolation || error.code === 'NATIVE_GEMINI_STORAGE_VIOLATION') throw error;
    await log(`❌ Failed to validate Gemini CLI connection: ${error.message}`, { level: 'error' });
    await log('   💡 Make sure Gemini CLI is installed, authenticated, and accessible', { level: 'error' });
    return false;
  }
};

// Function to handle Gemini runtime switching (if applicable)
export const handleGeminiRuntimeSwitch = async () => {
  await log('ℹ️  Gemini runtime handling not required for this operation');
};

/** Check if Playwright MCP is available for Gemini prompt hints @returns {Promise<boolean>} */
export const checkPlaywrightMcpAvailability = checkPlaywrightMcpPackageAvailability;

// Main function to execute Gemini with prompts and settings
export const executeGemini = async params => {
  const { issueUrl, issueNumber, prNumber, prUrl, branchName, tempDir, workspaceTmpDir, isContinueMode, mergeStateStatus, forkedRepo, feedbackLines, cloneStatusLines, forkActionsUrl, owner, repo, argv, log, setLogFile, getLogFile, formatAligned, getResourceSnapshot, geminiPath = 'gemini', $ } = params;
  const initialStorage = await admitNativeGeminiStorage({ command: geminiPath, useRouter: argv?.useRouter });

  const { buildUserPrompt, buildSystemPrompt } = await import('../../prompts/gemini.mjs');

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
  });

  if (argv.verbose) {
    await log('\n📝 Final prompt structure:', { verbose: true });
    await log(`   Characters: ${prompt.length}`, { verbose: true });
    await log(`   System prompt characters: ${systemPrompt.length}`, { verbose: true });
    if (feedbackLines && feedbackLines.length > 0) {
      await log('   Feedback info: Included', { verbose: true });
    }

    // The full prompts are logged where they are sent (logFinalPrompts), dry runs included.
  }

  return await executeGeminiCommand({
    tempDir,
    workspaceTmpDir,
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
    geminiPath,
    $,
    [nativeStorageAdmission]: initialStorage,
  });
};

export const executeGeminiCommand = async params => {
  // Worker observation starts immediately, so admit direct invocations before it can probe or log.
  const storage = await admitNativeGeminiStorage({ command: params.geminiPath, useRouter: params.argv?.useRouter, expected: params[nativeStorageAdmission] });
  return runAutonomousTask('gemini', { ...params, [nativeStorageAdmission]: storage }, runTask);
};

const runTask = async (params, taskEnv) => {
  const { tempDir, workspaceTmpDir, branchName, prompt, systemPrompt: originalSystemPrompt, argv, log, formatAligned, getResourceSnapshot, forkedRepo, feedbackLines, geminiPath, $, waitForRetryDelay = waitWithCountdown } = params;
  const systemPrompt = withTaskMemory(withGeolocationPolicy(originalSystemPrompt, argv));
  const initialStorage = params[nativeStorageAdmission];
  const recheckStorage = () => admitNativeGeminiStorage({ command: geminiPath, useRouter: argv?.useRouter, expected: initialStorage });

  let retryCount = 0;
  // Issue #2169: retries are bounded by a wall-clock budget (12 h by default, configurable via
  // HIVE_MIND_TRANSIENT_ERROR_RETRY_BUDGET_MS) instead of a low attempt count.
  const transientRetryBudget = createTransientRetryBudget();
  const retryProgress = createRetryProgressObserver({
    tool: 'gemini',
    budget: transientRetryBudget,
    argv,
    log,
    onRecovery: () => {
      retryCount = 0;
    },
  });

  const executeWithRetry = async () => {
    await recheckStorage();
    if (retryCount === 0) {
      await log(`\n${formatAligned('🤖', 'Executing Gemini:', argv.model.toUpperCase())}`);
    } else {
      await log(`\n${formatAligned('🔄', 'Retry attempt:', `${retryCount} (${transientRetryBudget.describeProgress()})`)}`);
    }

    if (argv.verbose) {
      await log(`   Model: ${argv.model}`, { verbose: true });
      await log(`   Working directory: ${tempDir}`, { verbose: true });
      await log(`   Branch: ${branchName}`, { verbose: true });
      await log(`   Prompt length: ${prompt.length} chars`, { verbose: true });
      await log(`   System prompt length: ${systemPrompt.length} chars`, { verbose: true });
      await log(`   Feedback info included: ${feedbackLines && feedbackLines.length > 0 ? `Yes (${feedbackLines.length} lines)` : 'No'}`, { verbose: true });
    }

    const resourcesBefore = await getResourceSnapshot();
    await log('📈 System resources before execution:', { verbose: true });
    await log(`   Memory: ${resourcesBefore.memory.split('\n')[1]}`, { verbose: true });
    await log(`   Load: ${resourcesBefore.load}`, { verbose: true });

    const mappedModel = mapModelToId(argv.model || defaultModels.gemini);
    // Issue #2178: the repository is the only memory a hive-mind task keeps, so
    // `save_memory` and the background auto-memory extractor are switched off
    // before the CLI reads its settings.
    if (isAgentMemoryDisabled(argv)) await ensureGeminiFamilyMemoryDisabled({ tool: 'gemini', log });
    // Issue #2236: Gemini's next-speaker probe and LLM tool-call correction are both extra
    // calls in a run nobody is watching; compaction (model.compressionThreshold)
    // is set separately below (issue #2771).
    if (isAuxiliaryModelCallsDisabled(argv)) await ensureGeminiFamilyAuxiliaryDisabled({ tool: 'gemini', log });
    // Issue #2771: keep compaction (model.compressionThreshold) below the long-context price
    // cliff, honouring --sub-session-size.
    await applyGeminiFamilyPricingTier({ tool: 'gemini', argv, modelId: mappedModel, log });
    // Issue #2130: Formal AI runs the native CLI against a local Formal AI server (no argv wrapper).
    const toolInvocation = await resolveFormalAiToolExecution({ tool: 'gemini', model: argv.model || defaultModels.gemini, toolPath: initialStorage?.command || geminiPath, workdir: tempDir, log, verbose: argv.verbose, prepareOnly: isPrepareOnly(argv) });
    const geminiEnv = { ...process.env, ...toolInvocation.env, ...buildGeolocationEnv(argv), ...taskEnv };
    if (argv.useRouter === true) geminiEnv.HIVE_MIND_USE_ROUTER = '1';
    const finalStorage = await admitNativeGeminiStorage({ env: geminiEnv, command: toolInvocation.command, useRouter: argv.useRouter, expected: initialStorage });
    Object.assign(geminiEnv, finalStorage?.env);
    const geminiCommand = finalStorage?.command || toolInvocation.command;
    const combinedPrompt = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;

    if (argv.resume) {
      await log(`🔄 Resuming from Gemini session: ${argv.resume}`);
    }

    // Issue #1809: build args via shared helper so verbose/sandbox/include-dirs
    // toggles stay consistent between the logged command and the real invocation.
    const geminiArgList = buildGeminiArgs(argv, mappedModel, { tempDir, workspaceTmpDir });
    const fullCommand = `(cd ${shellQuote(tempDir)} && ${toolInvocation.displayCommand} ${geminiArgList.map(shellQuote).join(' ')} <<< <prompt>)`;

    await logFinalPrompts({ log, tool: 'gemini', prompts: [{ kind: 'combined', text: combinedPrompt, delivery: 'stdin', keepEmpty: true }] }); // PR #4083 feedback
    const preparedResult = await logPreparedToolCommand({ argv, fullCommand, log, formatAligned });
    await recheckStorage();
    if (preparedResult) return preparedResult;

    let geminiJsonState = {};
    let allOutput = '';
    let exitCode = 0;
    let sessionId = argv.resume || null;
    let limitReached = false;
    let limitResetTime = null;
    let lastMessage = '',
      lastStderr = '';
    let plainTextError = null;
    let routerStream;

    try {
      // Issue #1809: feed the prompt directly to gemini-cli stdin via command-stream
      // instead of "cat <file> | gemini" — the pipeline form swallowed the upstream
      // non-zero exit code (no pipefail) and yielded false success: true reports.
      assertRouterTaskAuthentication({ tool: 'gemini', cwd: tempDir, env: geminiEnv });
      const execCommand = $({
        cwd: tempDir,
        stdin: combinedPrompt,
        mirror: false,
        capture: false,
        env: geminiEnv,
      })`${geminiCommand} ${geminiArgList}`;
      routerStream = streamWithRouterAuthenticationGuard({ command: execCommand, tool: 'gemini', env: geminiEnv, cwd: tempDir, log });

      await log(`${formatAligned('📋', 'Command details:', '')}`);
      await log(formatAligned('📂', 'Working directory:', tempDir, 2));
      await log(formatAligned('🌿', 'Branch:', branchName, 2));
      await log(formatAligned('🤖', 'Model:', `Gemini ${argv.model.toUpperCase()}`, 2));
      if (argv.fork && forkedRepo) {
        await log(formatAligned('🍴', 'Fork:', forkedRepo, 2));
      }

      await log(`\n${formatAligned('▶️', 'Streaming output:', '')}\n`);

      const toolCallLoopGuard = createToolCallLoopGuard({ log, limit: resolveRepeatedToolCallLimit({ argv }), stopSession: async () => execCommand?.kill?.('SIGTERM') }); // Issue #2316; opt-in since #2395
      for await (const chunk of routerStream) {
        if (chunk.type === 'stdout') {
          const output = chunk.data.toString();
          await log(output, { stream: 'stdout' });
          allOutput += output;
          geminiJsonState = parseGeminiJsonOutput(output, geminiJsonState, mappedModel, { onEvent: retryProgress.observe });
          await retryProgress.flushLog();
          await toolCallLoopGuard.observeOutput(output);
          if (geminiJsonState.sessionId) {
            sessionId = geminiJsonState.sessionId;
          }
          if (geminiJsonState.resultSummary) {
            lastMessage = geminiJsonState.resultSummary;
          } else {
            lastMessage = output;
          }
          if (!plainTextError) plainTextError = detectGeminiPlainTextError(output);
        } else if (chunk.type === 'stderr') {
          const errorOutput = chunk.data.toString();
          if (errorOutput) {
            await log(errorOutput, { stream: 'stderr' });
            allOutput += errorOutput;
            lastMessage = lastStderr = errorOutput;
            if (!plainTextError) plainTextError = detectGeminiPlainTextError(errorOutput);
          }
        } else if (chunk.type === 'exit') {
          exitCode = chunk.code;
        }
      }

      // Issue #1809: require positive evidence that gemini-cli actually ran.
      // An empty JSONL stream + exit 0 (e.g. when stdin is closed early) used
      // to be reported as success: true with messageCount: 0.
      const observedJsonEvents = Object.values(geminiJsonState.eventCounts || {}).reduce((sum, count) => sum + count, 0);
      const hasMeaningfulOutput = observedJsonEvents > 0;

      // Promote the detected plain-text error into the structured error list
      // so downstream retry / usage-limit detection picks it up.
      if (plainTextError && !geminiJsonState.errorMessages?.some(m => m === plainTextError.message)) {
        geminiJsonState.errorMessages = geminiJsonState.errorMessages || [];
        geminiJsonState.errorMessages.push(plainTextError.message);
        await log(`⚠️ Gemini CLI reported a plain-text error: [${plainTextError.type}] ${plainTextError.message}`, { level: 'warning', verbose: false });
      }

      const failedExit = exitCode !== 0;
      const hasJsonError = (geminiJsonState.errorMessages?.length || 0) > 0;
      // Zero JSONL events => the wrapper has nothing to attribute as model work,
      // so this run was effectively a no-op and must be reported as failure.
      const emittedNoEvents = !hasMeaningfulOutput;

      if (failedExit || hasJsonError || emittedNoEvents) {
        const errorText = geminiJsonState.errorMessages?.length > 0 ? geminiJsonState.errorMessages.join('\n') : allOutput || lastMessage;
        const retryableError = classifyRetryableError(errorText);
        if (retryableError.isRetryable) {
          const isRequestTimeoutRetry = retryableError.label === 'Request timeout';
          const maxRetries = isRequestTimeoutRetry ? retryLimits.maxRequestTimeoutRetries : retryLimits.maxTransientErrorRetries;
          // Issue #2169: the attempt count is only a runaway backstop — the 12-hour wall-clock budget
          // (configurable) decides when to stop, and every wait honours the 3-minute minimum.
          const retryDecision = transientRetryBudget.evaluate({
            network: retryableError.network,
            retryCount,
            maxRetries,
            initialDelayMs: isRequestTimeoutRetry ? retryLimits.initialRequestTimeoutDelayMs : retryLimits.initialTransientErrorDelayMs,
            maxDelayMs: isRequestTimeoutRetry ? retryLimits.maxRequestTimeoutDelayMs : retryLimits.maxTransientErrorDelayMs,
            minDelayMs: retryLimits.minTransientErrorDelayMs,
          });
          if (retryDecision.allowed) {
            transientRetryBudget.grant();
            if (sessionId && !argv.resume) argv.resume = sessionId;
            // Issue #2037: retry the same model on capacity errors before falling back;
            // after a capacity-driven model switch, retry quickly instead of waiting the
            // full transient backoff — the new model may be available now.
            const retryPlan = await prepareRetryAfterError({
              tool: 'gemini',
              argv,
              log,
              errorMessage: retryableError.message,
              retryCount,
              initialDelayMs: isRequestTimeoutRetry ? retryLimits.initialRequestTimeoutDelayMs : retryLimits.initialTransientErrorDelayMs,
              maxDelayMs: isRequestTimeoutRetry ? retryLimits.maxRequestTimeoutDelayMs : retryLimits.maxTransientErrorDelayMs,
              minDelayMs: retryLimits.minTransientErrorDelayMs,
            });
            const delay = retryPlan.delay;
            const delayLabel = delay >= 60000 ? `${Math.round(delay / 60000)} min` : `${Math.round(delay / 1000)}s`;
            await log(`\n⚠️ ${retryableError.label} detected. Retry ${retryCount + 1} in ${delayLabel}${argv.resume ? ' (resume requested)' : ''} (${transientRetryBudget.describeProgress()})...`, { level: 'warning' });
            await waitForRetryDelay(delay, log);
            await log('\n🔄 Retrying now...');
            retryCount++;
            return await executeWithRetry();
          }
          await log(`\n\n❌ ${retryableError.label} persisted: ${transientRetryBudget.describeExhaustion(retryDecision)}`, { level: 'error' });
        }

        const limitInfo = detectUsageLimit(errorText);
        if (limitInfo.isUsageLimit) {
          limitReached = true;
          limitResetTime = limitInfo.resetTime;

          // Issue #942: build proper solve resume command (preserves tool/model/dir).
          const solveResumeCmd = __geminiBuildSolveResumeCmd(argv, sessionId, tempDir);
          const messageLines = formatUsageLimitMessage({
            tool: 'Gemini CLI',
            resetTime: limitInfo.resetTime,
            sessionId,
            solveResumeCommand: solveResumeCmd,
          });

          for (const line of messageLines) {
            await log(line, { level: 'warning' });
          }
        } else if (exitCode === 130) {
          await log('\n\n⚠️ Gemini command interrupted (CTRL+C)');
        } else {
          await log(`\n\n❌ Gemini command failed with exit code ${exitCode}`, { level: 'error' });
        }

        const resourcesAfter = await getResourceSnapshot();
        await log('\n📈 System resources after execution:', { verbose: true });
        await log(`   Memory: ${resourcesAfter.memory.split('\n')[1]}`, { verbose: true });
        await log(`   Load: ${resourcesAfter.load}`, { verbose: true });

        return {
          success: false,
          sessionId,
          limitReached,
          limitResetTime,
          messageCount: geminiJsonState.messageCount || 0,
          toolUseCount: geminiJsonState.toolUseCount || 0,
          resultModelUsage: geminiJsonState.resultModelUsage || buildGeminiResultModelUsage(mappedModel),
          pricingInfo: buildGeminiPricingInfo(mappedModel),
          publicPricingEstimate: buildGeminiPricingInfo(mappedModel).totalCostUSD,
          resultSummary: geminiJsonState.resultSummary || null,
          // Issue #1845/#1941: surface the actual error, rejecting meaningless fragments (e.g. a lone "}")
          errorInfo: { message: buildToolErrorMessage({ lastMessage: geminiJsonState.errorMessages?.length ? errorText : lastStderr, exitCode, fallback: `Gemini command failed with exit code ${exitCode}`, toolLabel: 'Gemini' }), exitCode },
        };
      }

      // Issue #1990: exit 0 and a non-empty stream are necessary but NOT
      // sufficient. gemini-cli's stream-json ends with a terminal `result` event;
      // a run that did work but never emitted it was cut off mid-run (e.g. the
      // docker container ran out of disk) and must be registered as a failure so
      // the session is preserved for a context-preserving restart and — under
      // docker isolation — the container filesystem is kept for inspection.
      const completionHealth = getTerminalEventCompletionHealth({
        eventCounts: geminiJsonState.eventCounts,
        terminalEventTypes: ['result'],
        hadActivity: (geminiJsonState.messageCount || 0) > 0 || (geminiJsonState.toolUseCount || 0) > 0,
        diskEvidenceTexts: [
          { source: 'output', text: allOutput },
          { source: 'result-summary', text: geminiJsonState.resultSummary },
        ],
      });
      if (!completionHealth.healthy) {
        await log('\n\n❌ Gemini exited 0 but the run did not complete — treating as failure', { level: 'error' });
        for (const reason of completionHealth.reasons) {
          await log(`   • ${reason}`, { level: 'error' });
        }
        if (completionHealth.diskPressureDetected) {
          await log('   💽 Disk-exhaustion evidence (diagnostic):', { level: 'error' });
          for (const evidence of completionHealth.diskEvidence.slice(0, 5)) {
            await log(`      ↳ [${evidence.source}] ${evidence.text}`, { level: 'error' });
          }
          await log('   💡 Free disk space before retrying. Under docker isolation the container is preserved on failure for inspection.', { level: 'error' });
        }
        if (sessionId && !argv.resume) argv.resume = sessionId;
        return {
          success: false,
          sessionId,
          limitReached,
          limitResetTime,
          messageCount: geminiJsonState.messageCount || 0,
          toolUseCount: geminiJsonState.toolUseCount || 0,
          resultModelUsage: geminiJsonState.resultModelUsage || buildGeminiResultModelUsage(mappedModel),
          pricingInfo: buildGeminiPricingInfo(mappedModel),
          publicPricingEstimate: buildGeminiPricingInfo(mappedModel).totalCostUSD,
          resultSummary: geminiJsonState.resultSummary || null,
          completionHealth,
          incompleteSession: completionHealth.incompleteSession,
          diskPressureDetected: completionHealth.diskPressureDetected,
          errorInfo: { message: completionHealth.reasons.join(' ') },
        };
      }

      await log('\n\n✅ Gemini command completed');
      await log(`📊 Total messages: ${geminiJsonState.messageCount || 0}, Tool uses: ${geminiJsonState.toolUseCount || 0}`);
      if (geminiJsonState.resultSummary) {
        await log('📝 Captured result summary from Gemini output', { verbose: true });
      }

      return {
        success: true,
        sessionId,
        limitReached,
        limitResetTime,
        messageCount: geminiJsonState.messageCount || 0,
        toolUseCount: geminiJsonState.toolUseCount || 0,
        resultModelUsage: geminiJsonState.resultModelUsage || buildGeminiResultModelUsage(mappedModel),
        pricingInfo: buildGeminiPricingInfo(mappedModel),
        publicPricingEstimate: buildGeminiPricingInfo(mappedModel).totalCostUSD,
        resultSummary: geminiJsonState.resultSummary || null,
      };
    } catch (error) {
      if (error.code === 'NATIVE_GEMINI_STORAGE_VIOLATION') throw error;
      const authenticationError = (await routerStream?.close({ cancel: true })) || resolveRouterAuthenticationError(error, { tool: 'gemini', cwd: tempDir, env: geminiEnv });
      if (authenticationError) return { success: false, sessionId, routerAuthViolation: authenticationError.routerAuthViolation, errorInfo: { message: authenticationError.message } };
      reportError(error, {
        context: 'execute_gemini',
        command: params.command,
        geminiPath: params.geminiPath,
        operation: 'run_gemini_command',
      });

      if (await retryTransientFailure({ tool: 'gemini', retryableError: classifyRetryableError(error), sessionId, argv, log, budget: transientRetryBudget, retryCount, waitForRetryDelay })) {
        retryCount++;
        return await executeWithRetry();
      }
      await log(`\n\n❌ Error executing Gemini command: ${error.message}`, { level: 'error' });
      return {
        success: false,
        sessionId,
        limitReached: false,
        limitResetTime: null,
        messageCount: 0,
        toolUseCount: 0,
        resultModelUsage: null,
        pricingInfo: null,
        publicPricingEstimate: null,
        resultSummary: null,
        // Issue #1845: surface the actual exception message so callers can show it to users
        errorInfo: { message: error.message || error.toString() },
      };
    }
  };

  return await executeWithRetry();
};

export const checkForUncommittedChanges = async (tempDir, owner, repo, branchName, $, log, autoCommit = false, autoRestartEnabled = true) => {
  await log('\n🔍 Checking for uncommitted changes...');
  // Issue #2119: AI tools leave scratch state (.formal-ai/, .playwright-mcp/) in
  // the workspace. Ignoring it here keeps it out of both this check and 'git add -A'.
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

          const addResult = await stageAgentChanges({ $, tempDir, log });
          if (addResult.code === 0) {
            const commitMessage = 'Auto-commit: Changes made by Gemini during problem-solving session';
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
        }

        if (autoRestartEnabled) {
          await log('');
          await log('⚠️  IMPORTANT: Uncommitted changes detected!');
          await log('   Gemini made changes that were not committed.');
          await log('');
          await log('🔄 AUTO-RESTART: Restarting Gemini to handle uncommitted changes...');
          await log('   Gemini will review the changes and decide what to commit.');
          await log('');
          return true;
        }

        await log('');
        await log('⚠️  Uncommitted changes detected but auto-restart is disabled.');
        await log('   Use --auto-restart-on-uncommitted-changes to enable or commit manually.');
        await log('');
        return false;
      }

      await log('✅ No uncommitted changes found');
      return false;
    }

    await log(`⚠️ Warning: Could not check git status: ${gitStatusResult.stderr?.toString().trim()}`, {
      level: 'warning',
    });
    return false;
  } catch (gitError) {
    reportError(gitError, {
      context: 'check_uncommitted_changes_gemini',
      tempDir,
      operation: 'git_status_check',
    });
    await log(`⚠️ Warning: Error checking for uncommitted changes: ${gitError.message}`, { level: 'warning' });
    return false;
  }
};

export default {
  validateGeminiConnection,
  handleGeminiRuntimeSwitch,
  checkPlaywrightMcpAvailability,
  parseGeminiJsonOutput,
  executeGemini,
  executeGeminiCommand,
  checkForUncommittedChanges,
};
