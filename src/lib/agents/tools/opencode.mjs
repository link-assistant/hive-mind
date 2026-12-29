#!/usr/bin/env node
import { resumeForTool } from '../../cli/solve/resume-command.mjs';
import { withTaskMemory } from '../../prompts/task-memory.mjs';
import { commandOutput } from '../../runtime/errors/transient-errors.mjs';
import { formatCost } from '../../github/cost-info.mjs';
import { runAutonomousTask } from '../../cli/tasks/autonomous-task.mjs';
import { buildGeolocationEnv, withGeolocationPolicy } from '../../prompts/geolocation-policy.mjs';
import { promptText } from '../../prompts/prompt-text.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';
import { assertRouterTaskAuthentication, isRouterAuthGuardRequired } from '../../router/auth-guard.mjs';
import { createRouterConnectionRunner, resolveRouterAuthenticationError, streamWithRouterAuthenticationGuard } from '../../router/command-stream.mjs';
// OpenCode-related utility functions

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
const fs = (await use('fs')).promises;
const path = (await use('path')).default;
const os = (await use('os')).default;

// Import log from general lib
import { log, isMeaningfulErrorText, buildToolErrorMessage } from '../../../lib.mjs';
import { reportError } from '../../telemetry/sentry.mjs';
import { timeouts, retryLimits } from '../../config/config.mjs';
import { formatUsageLimitMessage } from '../../limits/usage-limit.mjs';
import { sanitizeObjectStrings } from '../../logging/sanitize/unicode-sanitization.mjs';
import { opencodeModels, defaultModels } from '../../../models/index.mjs';
import { isPrepareOnly, logPreparedToolCommand, resolveFormalAiToolExecution } from '../../formal-ai/index.mjs';
import { checkPlaywrightMcpPackageAvailability, getOpenCodePlaywrightMcpDisableEnv } from '../../playwright/mcp.mjs';
import { createAgentTokenUsage, accumulateAgentStepFinishUsage, parseAgentTokenUsage as parseOpenCodeTokenUsage } from '../token-usage.mjs';
import { createJsonStreamScanner } from '../../runtime/json-stream.mjs';
import { extractAgentErrorText, isAgentErrorRecord, isRecoverableAgentToolError } from '../error-events.mjs';
import { combineClaudeUsageLimitVerdicts, usageLimitTextVerdict } from '../claude/runtime/usage-limit-sources.mjs'; // Issue #3570
import { createToolCallLoopGuard, resolveRepeatedToolCallLimit } from './runtime/call-loop-guard.mjs'; // Issue #2316, #2395
import { calculateAgentPricing } from './agent.mjs';
import { classifyRetryableError, createTransientRetryBudget, prepareRetryAfterError, retryTransientFailure, waitWithCountdown } from './runtime/retry.mjs';
import { createRetryProgressObserver } from './runtime/retry-progress.mjs';
import { stageAgentChanges, ensureAiToolScratchIgnored, filterAiToolScratchFromStatus } from '../ai-tool-scratch.mjs';
import { buildOpencodeAuxiliaryAgentConfig, isAuxiliaryModelCallsDisabled } from '../auxiliary-model-calls-policy.mjs'; // Issue #2236
import { assertSharedToolData } from './runtime/data-mounts.mjs';
import { logFinalPrompts } from '../../logging/prompt-log.mjs';
import { configureOpenCodeTask, detectOpenCodeV2, isOpenCodeV2 } from '../opencode/task-config.mjs';

export { parseOpenCodeTokenUsage };

// Model mapping to translate aliases to full model IDs for OpenCode
// Issue #1473: Uses centralized opencodeModels from models/index.mjs (single source of truth)
export const mapModelToId = model => {
  return opencodeModels[model] || model;
};

// Function to validate OpenCode connection
export const validateOpenCodeConnection = async (model = defaultModels.opencode, { useRouter = false } = {}) => {
  const connectionEnv = { ...process.env, ...buildGeolocationEnv() };
  const runConnection = createRouterConnectionRunner({ $, tool: 'opencode', useRouter, log, env: () => connectionEnv });
  const guardEnv = () => ({ ...process.env, ...(useRouter === true ? { HIVE_MIND_USE_ROUTER: '1' } : {}) });
  assertRouterTaskAuthentication({ tool: 'opencode', env: guardEnv() });
  await assertSharedToolData({ tool: 'opencode' });
  // Map model alias to full ID
  const mappedModel = mapModelToId(model);

  // Retry configuration
  const maxRetries = 3;
  let retryCount = 0;

  const attemptValidation = async () => {
    try {
      let native = false;
      if (retryCount === 0) {
        await log('🔍 Validating OpenCode connection...');
      } else {
        await log(`🔄 Retry attempt ${retryCount}/${maxRetries} for OpenCode validation...`);
      }

      // Check if OpenCode CLI is installed and get version
      try {
        assertRouterTaskAuthentication({ tool: 'opencode', env: guardEnv() });
        const versionResult = await runConnection`timeout ${Math.floor(timeouts.opencodeCli / 1000)} opencode --version`;
        if (versionResult.code === 0) {
          const version = versionResult.stdout?.toString().trim();
          native = isOpenCodeV2(version);
          if (retryCount === 0) {
            await log(`📦 OpenCode CLI version: ${version}`);
          }
        }
      } catch (versionError) {
        if (versionError.routerAuthViolation) throw versionError;
        if (retryCount === 0) {
          await log(`⚠️  OpenCode CLI version check failed (${versionError.code}), proceeding with connection test...`);
        }
      }

      // Test basic OpenCode functionality with a simple "hi" message
      // Check for non-error result to validate the connection
      assertRouterTaskAuthentication({ tool: 'opencode', env: guardEnv() });
      const routed = isRouterAuthGuardRequired(guardEnv());
      const selection = configureOpenCodeTask({ env: connectionEnv, model: routed ? model : mappedModel, routed, native });
      const args = [...(native ? ['--standalone'] : []), 'run', '--format', 'json', '--model', selection];
      const testResult = await runConnection`printf %s ${promptText('prompt.templates.connection.greeting', {}, { locale: 'en' })} | timeout ${Math.floor(timeouts.opencodeCli / 1000)} opencode ${args}`;

      if (testResult.code !== 0) {
        const stderr = testResult.stderr?.toString() || '';

        if (stderr.includes('auth') || stderr.includes('login')) {
          await log('❌ OpenCode authentication failed', { level: 'error' });
          await log('   💡 Please run: opencode auth', { level: 'error' });
          return false;
        }

        await log(`❌ OpenCode validation failed with exit code ${testResult.code}`, { level: 'error' });
        if (stderr) await log(`   Error: ${stderr.trim()}`, { level: 'error' });
        return false;
      }

      // Success
      await log('✅ OpenCode connection validated successfully');
      return true;
    } catch (error) {
      if (error.routerAuthViolation) throw error;
      await log(`❌ Failed to validate OpenCode connection: ${error.message}`, { level: 'error' });
      await log('   💡 Make sure OpenCode CLI is installed and accessible', { level: 'error' });
      return false;
    }
  };

  // Start the validation
  return await attemptValidation();
};

// Function to handle OpenCode runtime switching (if applicable)
export const handleOpenCodeRuntimeSwitch = async () => {
  // OpenCode is typically run as a CLI tool, runtime switching may not be applicable
  // This function can be used for any runtime-specific configurations if needed
  await log('ℹ️  OpenCode runtime handling not required for this operation');
};

/** Check if Playwright MCP is available for OpenCode @returns {Promise<boolean>} */
export const checkPlaywrightMcpAvailability = checkPlaywrightMcpPackageAvailability;

// Main function to execute OpenCode with prompts and settings
export const executeOpenCode = async params => {
  const { issueUrl, issueNumber, prNumber, prUrl, branchName, tempDir, workspaceTmpDir, isContinueMode, mergeStateStatus, forkedRepo, feedbackLines, cloneStatusLines, forkActionsUrl, owner, repo, argv, log, formatAligned, getResourceSnapshot, opencodePath = 'opencode', $ } = params;

  // Import prompt building functions from lib/prompts/opencode.mjs
  const { buildUserPrompt, buildSystemPrompt } = await import('../../prompts/opencode.mjs');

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

  // Execute the OpenCode command
  return await executeOpenCodeCommand({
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
    opencodePath,
    $,
  });
};

export const executeOpenCodeCommand = async params => runAutonomousTask('opencode', params, runTask);

const runTask = async (params, taskEnv) => {
  const { tempDir, branchName, prompt, systemPrompt: originalSystemPrompt, argv, log, formatAligned, getResourceSnapshot, forkedRepo, feedbackLines, opencodePath, $, waitForRetryDelay = waitWithCountdown } = params;
  const systemPrompt = withTaskMemory(withGeolocationPolicy(originalSystemPrompt, argv));

  // Retry configuration
  let retryCount = 0;
  // Issue #2169: retries are bounded by a wall-clock budget (12 h by default, configurable via
  // HIVE_MIND_TRANSIENT_ERROR_RETRY_BUDGET_MS) instead of a low attempt count.
  const transientRetryBudget = createTransientRetryBudget();
  const retryProgress = createRetryProgressObserver({
    tool: 'opencode',
    budget: transientRetryBudget,
    argv,
    log,
    onRecovery: () => {
      retryCount = 0;
    },
  });

  const executeWithRetry = async () => {
    // Execute opencode command from the cloned repository directory
    if (retryCount === 0) {
      await log(`\n${formatAligned('🤖', 'Executing OpenCode:', argv.model.toUpperCase())}`);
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

    const opencodeEnv = { ...process.env, ...buildGeolocationEnv(argv), ...taskEnv };
    if (argv.useRouter === true) opencodeEnv.HIVE_MIND_USE_ROUTER = '1';
    const routed = isRouterAuthGuardRequired(opencodeEnv);
    assertRouterTaskAuthentication({ tool: 'opencode', cwd: tempDir, env: opencodeEnv });
    await assertSharedToolData({ tool: 'opencode', env: opencodeEnv });

    // Apply Playwright MCP session state before launching OpenCode.
    if (argv.playwrightMcp === false) {
      Object.assign(opencodeEnv, await getOpenCodePlaywrightMcpDisableEnv({ env: opencodeEnv, cwd: tempDir, log }));
      await log('🎭 Playwright MCP physically disabled for this OpenCode session via --no-playwright-mcp', { verbose: true });
    }

    // Build OpenCode command
    let execCommand;
    let routerStream;

    // Map model alias to full ID
    // Issue #2130: Formal AI runs the native CLI against a local Formal AI server (no argv wrapper).
    const toolInvocation = await resolveFormalAiToolExecution({ tool: 'opencode', model: routed ? undefined : argv.model, toolPath: opencodePath, workdir: tempDir, log, verbose: argv.verbose, prepareOnly: isPrepareOnly(argv), env: opencodeEnv });
    Object.assign(opencodeEnv, toolInvocation.env, buildGeolocationEnv(argv));
    await assertSharedToolData({ tool: 'opencode', env: opencodeEnv });
    const native = await detectOpenCodeV2(toolInvocation.command, opencodeEnv);
    const mappedModel = routed ? argv.model : mapModelToId(argv.model);
    const selection = configureOpenCodeTask({ env: opencodeEnv, model: mappedModel, routed, native });
    const streamingTokenUsage = createAgentTokenUsage();

    // Build opencode command arguments
    const opencodeArgs = [...(native ? ['--standalone'] : []), 'run', '--format', 'json'];
    if (argv.resume) {
      await log(`🔄 Resuming from session: ${argv.resume}`);
      opencodeArgs.push('--session', argv.resume);
    }
    opencodeArgs.push('--model', selection);

    // For OpenCode, we pass the prompt via stdin
    // The system prompt is typically not supported separately in opencode
    // We'll combine system and user prompts into a single message
    const combinedPrompt = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;

    // Write the combined prompt to a file for piping
    // Use OS temporary directory instead of repository workspace to avoid polluting the repo
    const promptFile = path.join(os.tmpdir(), `opencode_prompt_${Date.now()}_${process.pid}.txt`);
    await fs.writeFile(promptFile, combinedPrompt);
    await logFinalPrompts({ log, tool: 'opencode', prompts: [{ kind: 'combined', text: combinedPrompt, delivery: `stdin from file ${promptFile}`, keepEmpty: true }] }); // PR #4083 feedback

    // Build the full command - pipe the prompt file to opencode
    const fullCommand = `(cd "${tempDir}" && cat "${promptFile}" | ${[toolInvocation.displayCommand, ...opencodeArgs].join(' ')})`;

    const preparedResult = await logPreparedToolCommand({ argv, fullCommand, log, formatAligned });
    if (preparedResult) return preparedResult;

    // Create OpenCode configuration file with unrestricted permissions
    // This allows OpenCode to access files outside the working directory without prompting
    // Fixes issue #755: "Permission required to run: Access file outside working directory"
    // Reference: https://opencode.ai/docs/config - see permissions documentation
    const opencodeConfigPath = path.join(tempDir, 'opencode.json');
    let sessionId = argv.resume || null;
    const opencodeConfig = {
      $schema: 'https://opencode.ai/config.json',
      permission: {
        // All tool permissions set to 'allow' for unrestricted autonomous execution
        // See: https://github.com/sst/opencode - permission options: "allow", "ask", "deny"
        edit: 'allow', // File modification operations
        bash: 'allow', // Command execution
        webfetch: 'allow', // Web page retrieval
        skill: 'allow', // Custom skills execution
        doom_loop: 'allow', // Allow repeated identical tool calls (default: ask)
        external_directory: 'allow', // File operations outside working directory (default: ask)
      },
    };
    // Issue #2236: OpenCode's hidden `title` and `summary` agents are separate
    // model calls made for a session list nobody in an autonomous run opens —
    // `SessionPrompt.ensureTitle` fires on every fresh `opencode run`, because the
    // session title is still the generated "New session - <timestamp>" default.
    // The `compaction` agent is deliberately left enabled: it is the summarization
    // that keeps a long task inside its context window.
    const disabledAgents = buildOpencodeAuxiliaryAgentConfig(isAuxiliaryModelCallsDisabled(argv));
    if (Object.keys(disabledAgents).length > 0) opencodeConfig.agent = disabledAgents;
    try {
      await fs.writeFile(opencodeConfigPath, JSON.stringify(opencodeConfig, null, 2));
      if (argv.verbose) {
        await log(`   Created OpenCode config: ${opencodeConfigPath}`, { verbose: true });
        await log('   Permissions set: edit=allow, bash=allow, webfetch=allow, skill=allow, doom_loop=allow, external_directory=allow', { verbose: true });
        if (Object.keys(disabledAgents).length > 0) {
          await log(`   🔕 Non-essential agents disabled: ${Object.keys(disabledAgents).join(', ')} (compaction stays on, issue #2236)`, { verbose: true });
        }
      }
    } catch (configError) {
      await log(`⚠️  Warning: Could not create OpenCode config file: ${configError.message}`, { level: 'warning' });
    }

    const buildPricingInfo = async () => {
      const tokenUsage = streamingTokenUsage;
      if (tokenUsage.stepCount === 0) {
        return { tokenUsage, pricingInfo: null, publicPricingEstimate: null };
      }
      const pricingInfo = await calculateAgentPricing(mappedModel, tokenUsage);
      return { tokenUsage, pricingInfo, publicPricingEstimate: pricingInfo?.totalCostUSD ?? null };
    };

    try {
      // Pipe the prompt file to opencode via stdin
      await assertSharedToolData({ tool: 'opencode', env: opencodeEnv });
      assertRouterTaskAuthentication({ tool: 'opencode', cwd: tempDir, env: opencodeEnv });
      const commandRunner = $({ cwd: tempDir, mirror: false, capture: false, env: opencodeEnv });
      execCommand = commandRunner`cat ${promptFile} | ${toolInvocation.command} ${opencodeArgs}`;

      routerStream = streamWithRouterAuthenticationGuard({ command: execCommand, tool: 'opencode', env: opencodeEnv, cwd: tempDir, log });
      await log(`${formatAligned('📋', 'Command details:', '')}`);
      await log(formatAligned('📂', 'Working directory:', tempDir, 2));
      await log(formatAligned('🌿', 'Branch:', branchName, 2));
      await log(formatAligned('🤖', 'Model:', `OpenCode ${argv.model.toUpperCase()}`, 2));
      if (argv.fork && forkedRepo) {
        await log(formatAligned('🍴', 'Fork:', forkedRepo, 2));
      }

      await log(`\n${formatAligned('▶️', 'Streaming output:', '')}\n`);

      let exitCode = 0;

      let limitReached = false;
      let limitResetTime = null;
      let limitTimezone = null;
      let lastMessage = '';
      let lastTextContent = ''; // Issue #1263: Track last text content for result summary
      let allOutput = ''; // Collect all output for error detection
      const errorRecordTexts = []; // Issue #3570: `{"type":"error"}` records, a usage-limit source besides the last chunk

      // Issue #2119: frame records by balanced JSON instead of by newlines, so
      // pretty-printed, concatenated and chunk-split records are all counted.
      // The previous per-chunk try/catch also aborted parsing of the whole
      // chunk as soon as one line was not JSON.
      const stdoutScanner = createJsonStreamScanner();
      const stderrScanner = createJsonStreamScanner();
      const toolCallLoopGuard = createToolCallLoopGuard({ log, limit: resolveRepeatedToolCallLimit({ argv }), stopSession: async () => execCommand?.kill?.('SIGTERM') }); // Issue #2316; opt-in since #2395

      // Issue #2136: count the JSON records that arrive on stderr. OpenCode has
      // no terminal-event completion gate (success is decided by the exit code),
      // so unlike codex and qwen these records cannot fail a healthy run — but
      // they do feed `lastTextContent` and token usage, and a CLI that echoes a
      // nested agent's stream would silently skew both. Issue #1263 added stderr
      // parsing deliberately (some OpenCode-derived CLIs emit their records
      // there), so the behaviour is kept and only made visible.
      let stderrJsonRecordCount = 0;

      const handleOpenCodeRecords = (events, { source = 'stdout' } = {}) => {
        for (const event of events) {
          if (event.type !== 'json') continue;
          if (source === 'stderr') stderrJsonRecordCount++;
          const data = sanitizeObjectStrings(event.value);
          // Issue #1968: a bare `null`/primitive record must not abort the
          // rest of the chunk (data.type access would throw on null).
          if (data === null || typeof data !== 'object') continue;
          sessionId ||= data.sessionID || data.session_id || data.sessionId || null;
          retryProgress.observe(data);
          accumulateAgentStepFinishUsage(streamingTokenUsage, data);
          if (isAgentErrorRecord(data) && !isRecoverableAgentToolError(data)) errorRecordTexts.push(extractAgentErrorText(data));
          // Track text content for result summary
          // OpenCode outputs text via 'text', 'assistant', 'message', or 'result' type events
          // Issue #2130: OpenCode-derived CLIs nest assistant text under `part`
          // (`{"type":"text","part":{"type":"text","text":"…"}}`) with no
          // top-level `data.text`, which left `resultSummary` null.
          if (data.type === 'text' && (data.text || data.part?.text)) {
            lastTextContent = data.text || data.part.text;
          } else if (data.type === 'assistant' && data.message?.content) {
            const content = Array.isArray(data.message.content) ? data.message.content : [data.message.content];
            for (const item of content) {
              if (item.type === 'text' && item.text) {
                lastTextContent = item.text;
              }
            }
          } else if (data.type === 'message' && data.content) {
            if (typeof data.content === 'string') {
              lastTextContent = data.content;
            } else if (Array.isArray(data.content)) {
              for (const item of data.content) {
                if (item.type === 'text' && item.text) {
                  lastTextContent = item.text;
                }
              }
            }
          } else if (data.type === 'result' && data.result) {
            lastTextContent = data.result;
          }
        }
      };

      for await (const chunk of routerStream) {
        if (chunk.type === 'stdout') {
          const output = chunk.data.toString();
          await log(output, { stream: 'stdout' });

          allOutput += output;

          // Issue #1263: Parse JSON output to extract text content for result summary
          handleOpenCodeRecords(stdoutScanner.write(output));
          await retryProgress.flushLog();
          await toolCallLoopGuard.observeOutput(output);
        }

        if (chunk.type === 'stderr') {
          const errorOutput = chunk.data.toString();
          if (errorOutput) {
            await log(errorOutput, { stream: 'stderr' });
            lastMessage = errorOutput;
            allOutput += errorOutput;

            // Issue #1263: Also parse stderr for text content
            handleOpenCodeRecords(stderrScanner.write(errorOutput), { source: 'stderr' });
            await retryProgress.flushLog();
          }
        } else if (chunk.type === 'exit') {
          exitCode = chunk.code;
        }
      }

      // Release any record that was still being assembled when the stream ended.
      handleOpenCodeRecords(stdoutScanner.flush());
      await retryProgress.flushLog();
      handleOpenCodeRecords(stderrScanner.flush(), { source: 'stderr' });
      await retryProgress.flushLog();

      if (stderrJsonRecordCount > 0) {
        await log(`🪞 JSON records parsed from OpenCode stderr: ${stderrJsonRecordCount} (issue #2136: stderr is not a protocol stream — check these before trusting usage/summary)`, { verbose: true });
      }

      // Clean up the opencode.json config file to avoid polluting the repository
      try {
        await fs.unlink(opencodeConfigPath);
        if (argv.verbose) {
          await log(`   Cleaned up OpenCode config: ${opencodeConfigPath}`, { verbose: true });
        }
      } catch (cleanupError) {
        // Ignore cleanup errors - file may already be deleted or not exist
        if (argv.verbose) {
          await log(`   Note: Could not clean up OpenCode config: ${cleanupError.message}`, { verbose: true });
        }
      }

      // Check for permission prompt errors (these can hang the process)
      // Pattern: "Permission required to run:" or "Access file outside working directory"
      const hasPermissionPrompt = allOutput.includes('Permission required to run:') || allOutput.includes('Access file outside working directory') || allOutput.includes('● Allow once') || allOutput.includes('○ Always allow') || allOutput.includes('○ Reject');

      if (hasPermissionPrompt) {
        await log('\n\n❌ OpenCode encountered a permission prompt', { level: 'error' });
        await log('', { level: 'error' });
        await log('OpenCode CLI does not support autonomous agents in its full potential.', { level: 'error' });
        await log('Interactive permission prompts block automated execution, even with', { level: 'error' });
        await log('all permissions set to "allow" in opencode.json configuration.', { level: 'error' });
        await log('', { level: 'error' });
        await log('💡 Recommendation: Use @link-assistant/agent instead', { level: 'error' });
        await log('', { level: 'error' });
        await log('   @link-assistant/agent is a 100% unrestricted fork of OpenCode', { level: 'error' });
        await log('   specifically designed for autonomous agents in isolated environments.', { level: 'error' });
        await log('', { level: 'error' });
        await log('   Install: bun install -g @link-assistant/agent', { level: 'error' });
        await log('   Run with: --tool agent', { level: 'error' });
        await log('', { level: 'error' });
        await log('   More info: https://github.com/link-assistant/agent', { level: 'error' });
        await log('', { level: 'error' });

        const resourcesAfter = await getResourceSnapshot();
        await log('\n📈 System resources after execution:', { verbose: true });
        await log(`   Memory: ${resourcesAfter.memory.split('\n')[1]}`, { verbose: true });
        await log(`   Load: ${resourcesAfter.load}`, { verbose: true });

        const pricingResult = await buildPricingInfo();
        return {
          success: false,
          sessionId,
          limitReached: false,
          limitResetTime: null,
          permissionPromptDetected: true,
          ...pricingResult,
          resultSummary: lastTextContent || null, // Issue #1263: Use last text content from JSON output stream
          // Issue #1845: surface the actual error so callers can show it to users
          errorInfo: { message: 'OpenCode requested an interactive permission prompt (non-interactive run cannot continue)' },
        };
      }

      if (exitCode !== 0) {
        const retryableError = classifyRetryableError(allOutput || lastMessage);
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
              tool: 'opencode',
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

        // Check for usage limit errors first (more specific). Issue #3570: a failed
        // step is reported as a `{"type":"error"}` record, which need not be the last chunk.
        const verdicts = [usageLimitTextVerdict('last stdout chunk', lastMessage), ...errorRecordTexts.map(text => usageLimitTextVerdict('error record', text))];
        const limitInfo = combineClaudeUsageLimitVerdicts(verdicts, 'OpenCode');
        for (const v of verdicts) await log(`   ${v.isUsageLimit ? '✔' : '·'} usage-limit source ${v.source}: ${v.reason}`, { verbose: true });
        if (limitInfo.isUsageLimit) {
          limitReached = true;
          [limitResetTime, limitTimezone] = [limitInfo.resetTime, limitInfo.timezone];

          // Format and display user-friendly message
          const messageLines = formatUsageLimitMessage({
            tool: 'OpenCode',
            resetTime: limitInfo.resetTime,
            sessionId,
            resumeCommand: resumeForTool(argv, sessionId, tempDir, 'opencode'),
          });

          for (const line of messageLines) {
            await log(line, { level: 'warning' });
          }
        } else if (exitCode === 130) {
          await log('\n\n⚠️ OpenCode command interrupted (CTRL+C)');
        } else {
          await log(`\n\n❌ OpenCode command failed with exit code ${exitCode}`, { level: 'error' });
        }

        const resourcesAfter = await getResourceSnapshot();
        await log('\n📈 System resources after execution:', { verbose: true });
        await log(`   Memory: ${resourcesAfter.memory.split('\n')[1]}`, { verbose: true });
        await log(`   Load: ${resourcesAfter.load}`, { verbose: true });

        const pricingResult = await buildPricingInfo();
        return {
          success: false,
          sessionId,
          limitReached,
          limitResetTime,
          limitTimezone,
          ...pricingResult,
          resultSummary: lastTextContent || null, // Issue #1263: Use last text content from JSON output stream
          // Issue #1845: surface the actual error so callers can show it to users
          // Issue #1941: reject meaningless stream fragments (e.g. a lone "}").
          errorInfo: { message: buildToolErrorMessage({ lastMessage: isMeaningfulErrorText(lastMessage) ? lastMessage : null, exitCode, fallback: `OpenCode command failed with exit code ${exitCode}`, toolLabel: 'OpenCode' }), exitCode },
        };
      }

      await log('\n\n✅ OpenCode command completed');

      const pricingResult = await buildPricingInfo();
      if (pricingResult.tokenUsage.stepCount > 0) {
        await log('\n💰 Token Usage Summary:');
        await log(`   📊 ${pricingResult.pricingInfo?.modelName || mappedModel} (${pricingResult.tokenUsage.stepCount} steps):`);
        await log(`      Input tokens:     ${pricingResult.tokenUsage.inputTokens.toLocaleString()}`);
        await log(`      Output tokens:    ${pricingResult.tokenUsage.outputTokens.toLocaleString()}`);
        if (pricingResult.tokenUsage.reasoningTokens > 0 || pricingResult.tokenUsage.tokenFieldAvailability?.reasoningTokens) {
          await log(`      Reasoning tokens: ${pricingResult.tokenUsage.reasoningTokens.toLocaleString()}`);
        }
        if (pricingResult.tokenUsage.cacheReadTokens > 0 || pricingResult.tokenUsage.tokenFieldAvailability?.cacheReadTokens) {
          await log(`      Cache read:       ${pricingResult.tokenUsage.cacheReadTokens.toLocaleString()}`);
        }
        if (pricingResult.tokenUsage.cacheWriteTokens > 0 || pricingResult.tokenUsage.tokenFieldAvailability?.cacheWriteTokens) {
          await log(`      Cache write:      ${pricingResult.tokenUsage.cacheWriteTokens.toLocaleString()}`);
        }
        await log(formatCost(pricingResult.publicPricingEstimate, null, pricingResult.pricingInfo));
      }

      // Issue #1263: Log if result summary was captured
      if (lastTextContent) {
        await log('📝 Captured result summary from OpenCode output', { verbose: true });
      }

      return {
        success: true,
        sessionId,
        limitReached,
        limitResetTime,
        ...pricingResult,
        resultSummary: lastTextContent || null, // Issue #1263: Use last text content from JSON output stream
      };
    } catch (error) {
      const authenticationError = (await routerStream?.close({ cancel: true })) || resolveRouterAuthenticationError(error, { tool: 'opencode', cwd: tempDir, env: opencodeEnv });
      // Clean up the opencode.json config file even on error
      try {
        await fs.unlink(opencodeConfigPath);
      } catch {
        // Ignore cleanup errors
      }

      if (authenticationError) return { success: false, sessionId, routerAuthViolation: authenticationError.routerAuthViolation, errorInfo: { message: authenticationError.message } };
      reportError(error, {
        context: 'execute_opencode',
        command: params.command,
        opencodePath: params.opencodePath,
        operation: 'run_opencode_command',
      });

      if (await retryTransientFailure({ tool: 'opencode', retryableError: classifyRetryableError(error), sessionId, argv, log, budget: transientRetryBudget, retryCount, waitForRetryDelay })) {
        retryCount++;
        return await executeWithRetry();
      }
      await log(`\n\n❌ Error executing OpenCode command: ${error.message}`, { level: 'error' });
      return {
        success: false,
        sessionId,
        limitReached: false,
        limitResetTime: null,
        tokenUsage: streamingTokenUsage.stepCount > 0 ? streamingTokenUsage : null,
        pricingInfo: null,
        publicPricingEstimate: null,
        resultSummary: null, // Issue #1263: No result summary available on error
        // Issue #1845: surface the actual exception message so callers can show it to users
        errorInfo: { message: error.message || error.toString() },
      };
    }
  };

  // Start the execution with retry logic
  return await executeWithRetry();
};

export const checkForUncommittedChanges = async (tempDir, owner, repo, branchName, $, log, autoCommit = false, autoRestartEnabled = true) => {
  // Similar to Claude version, check for uncommitted changes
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
            const commitMessage = 'Auto-commit: Changes made by OpenCode during problem-solving session';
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
          await log('   OpenCode made changes that were not committed.');
          await log('');
          await log('🔄 AUTO-RESTART: Restarting OpenCode to handle uncommitted changes...');
          await log('   OpenCode will review the changes and decide what to commit.');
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
      context: 'check_uncommitted_changes_opencode',
      tempDir,
      operation: 'git_status_check',
    });
    await log(`⚠️ Warning: Error checking for uncommitted changes: ${gitError.message}`, { level: 'warning' });
    return false;
  }
};

// Export all functions as default object too
export default {
  validateOpenCodeConnection,
  handleOpenCodeRuntimeSwitch,
  checkPlaywrightMcpAvailability,
  executeOpenCode,
  executeOpenCodeCommand,
  checkForUncommittedChanges,
  parseOpenCodeTokenUsage,
};
