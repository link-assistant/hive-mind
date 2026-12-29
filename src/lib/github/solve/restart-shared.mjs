#!/usr/bin/env node
import { submoduleStatus } from '../../git/submodules.mjs';
import { codacyFeedback } from '../../../ci-state/lib/provider.mjs';
import { pullUrlFor as hostingPullUrl } from '../../git-hosting/context.mjs';
import { withForkSecurityNote, recheckForkSession } from '../repositories/fork-access.mjs';
import { promptText } from '../../prompts/prompt-text.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';

/**
 * Shared utilities for watch mode and auto-restart-until-mergeable mode
 *
 * This module contains common functions used by both:
 * - lib/github/solve/watch.mjs (--watch mode and temporary auto-restart)
 * - lib/github/merge/auto-merge.mjs (--auto-merge and --auto-restart-until-mergeable)
 *
 * Functions extracted to reduce duplication and ensure consistent behavior.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1190
 */

// Check if use is already defined globally (when imported from solve.mjs)
// If not, fetch it (when running standalone)
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const use = globalThis.use;

// Use command-stream for consistent $ behavior across runtimes
const { $: __rawDollar$ } = await use('command-stream');
import { wrapDollarWithGhRetry } from '../rate-limit.mjs';
const $ = wrapDollarWithGhRetry(__rawDollar$);
const { quietProbe } = await import('../../runtime/quiet-probe.mjs'); // Issue #2293: one-word answers (`false`, `OPEN`) of every watch check stay out of the log
// Import path and fs for cleanup operations
const path = (await use('path')).default;
const fs = (await use('fs')).promises;

// Import shared library functions
const lib = await import('../../../lib.mjs');
// Issue #2160: the real log-file accessors must be forwarded to every tool executor. Passing
// no-op stubs (or omitting them entirely) broke session-log renaming in restart/watch iterations
// ("⚠️ Could not rename log file: getLogFile is not a function").
const { log, formatAligned, extractToolErrorCore, getLogFile, setLogFile } = lib;
import { ensurePullRequestBaseBranch } from '../pulls/pr-base-guard.mjs';
const { ensureAiToolScratchIgnored, filterAiToolScratchFromStatus } = await import('../../agents/ai-tool-scratch.mjs');
const { RESOURCE_PHASE_RESTART_AFTER, RESOURCE_PHASE_RESTART_BEFORE, recordResourceSnapshot } = await import('../../cli/solve/resource-diagnostics.mjs');
const { classifySessionResult } = await import('../../sessions/result.mjs'); // Issue #2316
const { takeRepeatedToolCallFeedback } = await import('../../agents/tools/runtime/call-loop-guard.mjs');
const { buildUncommittedChangesFeedback } = await import('../../git/uncommitted-changes-feedback.mjs');
// Issue #2123: shared draft/ready transitions for working sessions.
import { ensurePullRequestIsDraft, ensurePullRequestIsReady, ensurePullRequestStaysDraftAfterFailure } from '../pulls/pr-draft-state.mjs';
// Issue #2247 (H3): fingerprint each restart session so an identical repeat can be detected.
import { captureSessionOutcome, noteSessionInput, takeRepeatedSessionFeedback } from '../../sessions/progress.mjs';
import { emitSolveProgress } from '../../cli/solve/progress.mjs'; // Issue #4091

// Import Sentry integration
const sentryLib = await import('../../telemetry/sentry.mjs');
const { reportError } = sentryLib;

/**
 * Check if PR has been merged
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @returns {Promise<boolean>}
 */
export const checkPRMerged = async (owner, repo, prNumber) => {
  try {
    const prResult = await quietProbe($)`gh api repos/${owner}/${repo}/pulls/${prNumber} --jq '.merged'`;
    if (prResult.code === 0) {
      return prResult.stdout.toString().trim() === 'true';
    }
  } catch (error) {
    reportError(error, {
      context: 'check_pr_merged',
      owner,
      repo,
      prNumber,
      operation: 'check_merge_status',
    });
    // If we can't check, assume not merged
    return false;
  }
  return false;
};

/**
 * Check if PR is closed (but not merged)
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @returns {Promise<boolean>}
 */
export const checkPRClosed = async (owner, repo, prNumber) => {
  try {
    const prResult = await quietProbe($)`gh api repos/${owner}/${repo}/pulls/${prNumber} --jq '.state'`;
    if (prResult.code === 0) {
      return prResult.stdout.toString().trim() === 'closed';
    }
  } catch (error) {
    reportError(error, {
      context: 'check_pr_closed',
      owner,
      repo,
      prNumber,
      operation: 'check_close_status',
    });
    // If we can't check, assume not closed
    return false;
  }
  return false;
};

/**
 * Clean up .playwright-mcp/ folder to prevent browser automation artifacts
 * from triggering auto-restart (Issue #1124)
 * @param {string} tempDir - Temporary directory path
 * @param {Object} argv - Command line arguments
 */
export const cleanupPlaywrightMcpFolder = async (tempDir, argv = {}) => {
  if (argv.playwrightMcpAutoCleanup !== false) {
    const playwrightMcpDir = path.join(tempDir, '.playwright-mcp');
    try {
      const playwrightMcpExists = await fs
        .stat(playwrightMcpDir)
        .then(() => true)
        .catch(() => false);
      if (playwrightMcpExists) {
        await fs.rm(playwrightMcpDir, { recursive: true, force: true });
        await log('🧹 Cleaned up .playwright-mcp/ folder (browser automation artifacts)', { verbose: true });
      }
    } catch (cleanupError) {
      // Non-critical error, just log and continue
      await log(`⚠️  Could not clean up .playwright-mcp/ folder: ${cleanupError.message}`, { verbose: true });
    }
  }
};

/**
 * Check if there are uncommitted changes in the repository
 * @param {string} tempDir - Temporary directory path
 * @param {Object} argv - Command line arguments (optional)
 * @returns {Promise<boolean>}
 */
export const checkForUncommittedChanges = async (tempDir, argv = {}) => {
  // First, clean up .playwright-mcp/ folder to prevent false positives (Issue #1124)
  await cleanupPlaywrightMcpFolder(tempDir, argv);
  // Issue #2119: the same false positive, generalized - `.formal-ai/` and any
  // other AI tool scratch directory must not read as the AI's uncommitted work.
  await ensureAiToolScratchIgnored(tempDir, log);

  try {
    const gitStatusResult = await $({ cwd: tempDir })`git status --porcelain 2>&1`;
    if (gitStatusResult.code === 0) {
      const statusOutput = filterAiToolScratchFromStatus(gitStatusResult.stdout.toString().trim());
      return statusOutput.length > 0 || (await submoduleStatus({ tempDir, $ })).length > 0;
    }
  } catch (error) {
    reportError(error, {
      context: 'check_uncommitted_changes',
      tempDir,
      operation: 'git_status',
    });
    // If we can't check, assume no uncommitted changes
  }
  return false;
};

/**
 * Get uncommitted changes details for display
 * @param {string} tempDir - Temporary directory path
 * @returns {Promise<string[]>}
 */
export const getUncommittedChangesDetails = async tempDir => {
  const changes = [];
  try {
    const gitStatusResult = await $({ cwd: tempDir })`git status --porcelain 2>&1`;
    if (gitStatusResult.code === 0) {
      const statusOutput = filterAiToolScratchFromStatus(gitStatusResult.stdout.toString().trim());
      if (statusOutput) {
        changes.push(...statusOutput.split('\n'));
      }
      changes.push(...(await submoduleStatus({ tempDir, $ })));
    }
  } catch (error) {
    reportError(error, {
      context: 'get_uncommitted_changes_details',
      tempDir,
      operation: 'git_status',
    });
  }
  return changes;
};

/**
 * Execute the AI tool (Claude, OpenCode, Codex, Agent, Gemini, Qwen) for a restart iteration
 * This is the shared tool execution logic used by both watch mode and auto-restart-until-mergeable mode
 * @param {Object} params - Execution parameters
 * @returns {Promise<Object>} - Tool execution result
 */
/**
 * Issue #4091: an AI restart from the watch loop is the only time the Telegram
 * status says `⏳ Executing...` again, and the AI's own mirrored output keeps
 * its untimestamped console form (the watch loop timestamps its lines).
 */
export const executeToolIteration = async params => {
  if (!params.forkAccessChecked) await recheckForkSession({ ...params, $, log });
  const timestamps = lib.isConsoleTimestampsEnabled?.() === true;
  lib.setConsoleTimestamps?.(false);
  emitSolveProgress({ phase: 'executing', since: new Date().toISOString() });
  try {
    return await executeToolIterationNow({ ...params, feedbackLines: withForkSecurityNote(params.argv, params.feedbackLines) });
  } finally {
    lib.setConsoleTimestamps?.(timestamps);
  }
};

// Rebuild at the final tool boundary for initial restarts and every resume.
// Never pass cached findings, generic retry guidance or annotations to Codacy work.
export function iterationFeedback(params) {
  const { owner, repo, prNumber } = params;
  if (params.codacy) return withForkSecurityNote(params.argv, codacyFeedback({ owner, repo, prNumber }));
  return [...(params.feedbackLines || []), ...takeRepeatedSessionFeedback(), ...takeRepeatedToolCallFeedback()];
}

const executeToolIterationNow = async params => {
  const { issueUrl, owner, repo, issueNumber, prNumber, branchName, tempDir, workspaceTmpDir, mergeStateStatus, argv } = params;
  // Issue #2313: after two identical sessions with the same input, the next input
  // must differ; and the input is recorded so "no progress" is only concluded
  // when a changed input still produced the same outcome.
  const feedbackLines = iterationFeedback(params);
  noteSessionInput(feedbackLines);

  await recordResourceSnapshot({
    phase: RESOURCE_PHASE_RESTART_BEFORE,
    log,
    diskPath: '/',
    label: 'before AI restart iteration',
  });

  // Issue #2123: every restart/resume iteration is a new working session, so the PR must be
  // put back into draft before the AI starts changing it. This single call covers watch mode,
  // temporary auto-restart, auto-restart-until-mergeable, escalate, keep-working,
  // auto-ensure-requirements and the PR-placeholder restart, which all funnel through here.
  if (prNumber) {
    await ensurePullRequestIsDraft({
      owner,
      repo,
      prNumber,
      $,
      log,
      formatAligned,
      reason: 'restart iteration',
      reportError,
    });
  }

  // Import necessary modules for tool execution
  const memoryCheck = await import('../../../memory-check.mjs');
  const { getResourceSnapshot } = memoryCheck;

  const { cascadePlaywrightMcpDisable } = await import('../../playwright/mcp.mjs');
  await cascadePlaywrightMcpDisable(argv, log);

  // Issue #2182: the terminal state transition below lives in `finally` so an
  // iteration can never leak an outstanding draft obligation. Issue #2263:
  // failure is not completion — it must turn that obligation into a deliberate
  // failure draft rather than converting corrupted/unverified work to ready.
  const changes = await import('../comments/session-changes.mjs');
  await changes.beginRestartChanges();
  let toolResult = null;
  try {
    if (argv.useAgentCommander) {
      const agentCommanderLib = await import('../../agents/tools/agent-commander.mjs');
      await agentCommanderLib.resolvePlaywrightMcpForAgentCommander({ argv, log, tool: argv.tool || 'claude' });

      toolResult = await agentCommanderLib.executeWithAgentCommander({
        issueUrl,
        issueNumber,
        prNumber,
        prUrl: prNumber ? hostingPullUrl(owner, repo, prNumber) : undefined,
        branchName,
        tempDir,
        workspaceTmpDir: params.workspaceTmpDir,
        isContinueMode: true,
        mergeStateStatus,
        forkedRepo: argv.workRepository,
        feedbackLines,
        forkActionsUrl: null,
        owner,
        repo,
        argv,
        log,
        formatAligned,
        getResourceSnapshot,
        setLogFile,
        getLogFile,
        $,
      });
    } else if (argv.tool === 'opencode') {
      // Use OpenCode
      const opencodeExecLib = await import('../../agents/tools/opencode.mjs');
      const { executeOpenCode, checkPlaywrightMcpAvailability } = opencodeExecLib;
      const opencodePath = argv.opencodePath || 'opencode';

      if (argv.promptPlaywrightMcp) {
        const playwrightMcpAvailable = await checkPlaywrightMcpAvailability();
        if (playwrightMcpAvailable) {
          await log('🎭 Playwright MCP detected - enabling browser automation hints', { verbose: true });
        } else {
          await log('ℹ️  Playwright MCP not detected - browser automation hints will be disabled', { verbose: true });
          argv.promptPlaywrightMcp = false;
        }
      } else {
        await log('ℹ️  Playwright MCP explicitly disabled via --no-prompt-playwright-mcp', { verbose: true });
      }

      toolResult = await executeOpenCode({
        issueUrl,
        issueNumber,
        prNumber,
        prUrl: prNumber ? hostingPullUrl(owner, repo, prNumber) : undefined,
        branchName,
        tempDir,
        workspaceTmpDir,
        isContinueMode: true,
        mergeStateStatus,
        forkedRepo: argv.workRepository,
        feedbackLines,
        owner,
        repo,
        argv,
        log,
        formatAligned,
        getResourceSnapshot,
        setLogFile,
        getLogFile,
        opencodePath,
        $,
      });
    } else if (argv.tool === 'codex') {
      // Use Codex
      const codexExecLib = await import('../../agents/tools/codex.mjs');
      const { executeCodex, checkPlaywrightMcpAvailability } = codexExecLib;
      const codexPath = argv.codexPath || 'codex';

      if (argv.promptPlaywrightMcp) {
        const playwrightMcpAvailable = await checkPlaywrightMcpAvailability();
        if (playwrightMcpAvailable) {
          await log('🎭 Playwright MCP detected - enabling browser automation hints', { verbose: true });
        } else {
          await log('ℹ️  Playwright MCP not detected - browser automation hints will be disabled', { verbose: true });
          argv.promptPlaywrightMcp = false;
        }
      } else {
        await log('ℹ️  Playwright MCP explicitly disabled via --no-prompt-playwright-mcp', { verbose: true });
      }

      toolResult = await executeCodex({
        issueUrl,
        issueNumber,
        prNumber,
        prUrl: prNumber ? hostingPullUrl(owner, repo, prNumber) : undefined,
        branchName,
        tempDir,
        workspaceTmpDir,
        isContinueMode: true,
        mergeStateStatus,
        forkedRepo: argv.workRepository,
        feedbackLines,
        forkActionsUrl: null,
        owner,
        repo,
        argv,
        log,
        setLogFile,
        getLogFile,
        formatAligned,
        getResourceSnapshot,
        codexPath,
        $,
      });
    } else if (argv.tool === 'agent') {
      // Use Agent
      const agentExecLib = await import('../../agents/tools/agent.mjs');
      const { executeAgent, checkPlaywrightMcpAvailability } = agentExecLib;
      const agentPath = argv.agentPath || 'agent';

      if (argv.promptPlaywrightMcp) {
        const playwrightMcpAvailable = await checkPlaywrightMcpAvailability();
        if (playwrightMcpAvailable) {
          await log('🎭 Playwright MCP detected - enabling browser automation hints', { verbose: true });
        } else {
          await log('ℹ️  Playwright MCP not detected - browser automation hints will be disabled', { verbose: true });
          argv.promptPlaywrightMcp = false;
        }
      } else {
        await log('ℹ️  Playwright MCP explicitly disabled via --no-prompt-playwright-mcp', { verbose: true });
      }

      toolResult = await executeAgent({
        issueUrl,
        issueNumber,
        prNumber,
        prUrl: prNumber ? hostingPullUrl(owner, repo, prNumber) : undefined,
        branchName,
        tempDir,
        workspaceTmpDir,
        isContinueMode: true,
        mergeStateStatus,
        forkedRepo: argv.workRepository,
        feedbackLines,
        forkActionsUrl: null,
        owner,
        repo,
        argv,
        log,
        formatAligned,
        getResourceSnapshot,
        setLogFile,
        getLogFile,
        agentPath,
        $,
      });
    } else if (argv.tool === 'antigravity') {
      const { executeAntigravity } = await import('../../agents/tools/antigravity.mjs');
      toolResult = await executeAntigravity({
        ...params,
        argv,
        prUrl: prNumber ? hostingPullUrl(owner, repo, prNumber) : undefined,
        isContinueMode: true,
        forkedRepo: argv.workRepository,
        feedbackLines,
        log,
        formatAligned,
        $,
      });
    } else if (argv.tool === 'gemini') {
      // Use Gemini
      const geminiExecLib = await import('../../agents/tools/gemini.mjs');
      const { executeGemini, checkPlaywrightMcpAvailability } = geminiExecLib;
      const geminiPath = argv.geminiPath || 'gemini';

      if (argv.promptPlaywrightMcp) {
        const playwrightMcpAvailable = await checkPlaywrightMcpAvailability();
        if (playwrightMcpAvailable) {
          await log('🎭 Playwright MCP detected - enabling browser automation hints', { verbose: true });
        } else {
          await log('ℹ️  Playwright MCP not detected - browser automation hints will be disabled', { verbose: true });
          argv.promptPlaywrightMcp = false;
        }
      } else {
        await log('ℹ️  Playwright MCP explicitly disabled via --no-prompt-playwright-mcp', { verbose: true });
      }

      toolResult = await executeGemini({
        issueUrl,
        issueNumber,
        prNumber,
        prUrl: prNumber ? hostingPullUrl(owner, repo, prNumber) : undefined,
        branchName,
        tempDir,
        workspaceTmpDir,
        isContinueMode: true,
        mergeStateStatus,
        forkedRepo: argv.workRepository,
        feedbackLines,
        forkActionsUrl: null,
        owner,
        repo,
        argv,
        log,
        setLogFile,
        getLogFile,
        formatAligned,
        getResourceSnapshot,
        geminiPath,
        $,
      });
    } else if (argv.tool === 'qwen') {
      // Use Qwen Code
      const qwenExecLib = await import('../../agents/tools/qwen.mjs');
      const { executeQwen, checkPlaywrightMcpAvailability } = qwenExecLib;
      const qwenPath = argv.qwenPath || 'qwen';

      if (argv.promptPlaywrightMcp) {
        const playwrightMcpAvailable = await checkPlaywrightMcpAvailability();
        if (playwrightMcpAvailable) {
          await log('🎭 Playwright MCP detected - enabling browser automation hints', { verbose: true });
        } else {
          await log('ℹ️  Playwright MCP not detected - browser automation hints will be disabled', { verbose: true });
          argv.promptPlaywrightMcp = false;
        }
      } else {
        await log('ℹ️  Playwright MCP explicitly disabled via --no-prompt-playwright-mcp', { verbose: true });
      }

      toolResult = await executeQwen({
        issueUrl,
        issueNumber,
        prNumber,
        prUrl: prNumber ? hostingPullUrl(owner, repo, prNumber) : undefined,
        branchName,
        tempDir,
        workspaceTmpDir,
        isContinueMode: true,
        mergeStateStatus,
        forkedRepo: argv.workRepository,
        feedbackLines,
        forkActionsUrl: null,
        owner,
        repo,
        argv,
        log,
        setLogFile,
        getLogFile,
        formatAligned,
        getResourceSnapshot,
        qwenPath,
        $,
      });
    } else {
      // Use Claude (default)
      const claudeExecLib = await import('../../agents/tools/claude.mjs');
      const { executeClaude, checkPlaywrightMcpAvailability } = claudeExecLib;
      const claudePath = argv.claudePath || 'claude';

      // Check for Playwright MCP availability if using Claude tool
      if (argv.tool === 'claude' || !argv.tool) {
        if (argv.promptPlaywrightMcp) {
          const playwrightMcpAvailable = await checkPlaywrightMcpAvailability();
          if (playwrightMcpAvailable) {
            await log('🎭 Playwright MCP detected - enabling browser automation hints', { verbose: true });
          } else {
            await log('ℹ️  Playwright MCP not detected - browser automation hints will be disabled', { verbose: true });
            argv.promptPlaywrightMcp = false;
          }
        } else {
          await log('ℹ️  Playwright MCP explicitly disabled via --no-prompt-playwright-mcp', { verbose: true });
        }
      }

      toolResult = await executeClaude({
        issueUrl,
        issueNumber,
        prNumber,
        prUrl: prNumber ? hostingPullUrl(owner, repo, prNumber) : undefined,
        branchName,
        tempDir,
        workspaceTmpDir,
        isContinueMode: true,
        mergeStateStatus,
        forkedRepo: argv.workRepository,
        feedbackLines,
        owner,
        repo,
        argv,
        log,
        formatAligned,
        getResourceSnapshot,
        setLogFile,
        getLogFile,
        claudePath,
        $,
      });
    }

    await changes.finishSessionChanges();
    toolResult = await classifySessionResult({ toolResult, argv, owner, repo, prNumber, $, log, tempDir });

    await ensurePullRequestBaseBranch({ owner, repo, prNumber, argv, log, formatAligned, $ });
    await recordResourceSnapshot({
      phase: RESOURCE_PHASE_RESTART_AFTER,
      log,
      diskPath: '/',
      label: 'after AI restart iteration',
    });

    // Issue #2090: every restart iteration starts a brand new tool session with
    // its own session UUID. Collect its development log here — this is the single
    // chokepoint shared by watch mode, auto-restart-until-mergeable,
    // keep-working, escalation and auto-ensure — otherwise only the very first
    // session of the process ever reached the pull request.
    // When the tool did not report a session id there is nothing to key a new
    // directory on, so extend the previously collected session instead of losing
    // this iteration's part of the log.
    const { finalizeActiveDevelopmentLog } = await import('../logs/development-log.finalize.mjs');
    await (toolResult?.sessionId ? finalizeActiveDevelopmentLog({ sessionId: toolResult.sessionId }) : finalizeActiveDevelopmentLog({ force: true }));

    // Issue #2247 (H3): record what this session ended with. Every restart path
    // funnels through here, so one call covers watch mode, auto-restart-until-
    // mergeable, keep-working, escalation and auto-ensure. The loops read the
    // verdict before they claim their next iteration from the shared budget.
    const sessionProgress = await captureSessionOutcome({ tempDir, toolResult, $, log, logFile: getLogFile(), label: params.sessionLabel || null, stallEvidence: params.stallEvidence !== false });
    if (sessionProgress?.repeated) {
      await log(formatAligned('⚠️', 'No progress:', 'this session ended exactly like the previous one', 2));
    }
    if (toolResult && typeof toolResult === 'object') toolResult.sessionProgress = sessionProgress;

    return toolResult;
  } finally {
    await changes.finishSessionChanges();
    if (prNumber) {
      // Repair links even when the last iteration fails or removes them.
      const { repairRequiredIssueLinks } = await import('../pulls/pr-issue-link-repair.mjs');
      if (issueNumber) await repairRequiredIssueLinks({ owner, repo, issueNumber, prNumber, argv, logger: log });
      if (toolResult?.success === true && toolResult?.errorDuringExecution !== true) {
        await ensurePullRequestIsReady({
          owner,
          repo,
          prNumber,
          $,
          log,
          formatAligned,
          reason: 'restart iteration finished successfully',
          requireChanges: true,
          reportError,
        });
      } else {
        await ensurePullRequestStaysDraftAfterFailure({
          owner,
          repo,
          prNumber,
          $,
          log,
          formatAligned,
          reason: extractToolErrorCore({ toolResult }) || 'restart iteration failed or verification did not succeed',
          reportError,
        });
      }
    }
  }
};

/**
 * Build standard instructions for auto-restart modes
 * These instructions ensure the AI agent addresses all aspects needed for mergeability
 * @returns {string[]} Array of instruction lines
 */
export const buildAutoRestartInstructions = () => {
  // Issue #2839: pre-existing CI failures are not exempt - the pull request cannot be released while CI fails.
  return ['', '='.repeat(60), promptText('prompt.templates.solve-restart-shared.buildAutoRestartInstructions.text1'), '='.repeat(60), '', promptText('prompt.templates.solve-restart-shared.buildAutoRestartInstructions.text2'), promptText('prompt.templates.solve-restart-shared.buildAutoRestartInstructions.text3'), promptText('prompt.templates.solve-restart-shared.buildAutoRestartInstructions.text4'), promptText('prompt.templates.solve-restart-shared.buildAutoRestartInstructions.text5'), ''];
};

// Issue #2313: shared with the pre-session check in lib/github/solve/preparation.mjs.
export { buildUncommittedChangesFeedback };

/**
 * Check if a tool result indicates an API error
 * @param {Object} toolResult - Tool execution result
 * @returns {boolean}
 */
export const isApiError = toolResult => {
  if (!toolResult) return false;

  // Issue #1845: runners report failures via `errorInfo` (e.g. claude sets
  // `errorInfo.message` but NOT `result`). Use the shared core-error extractor so an
  // "API Error:" is classified correctly regardless of which field the runner populated —
  // otherwise the MAX_API_ERROR_RETRIES guard never trips for claude and watch mode can
  // retry a hard API error indefinitely. `extractToolErrorCore` still falls back to
  // `result`, preserving the original behavior for runners that set it.
  const errorText = extractToolErrorCore({ toolResult });
  if (!errorText) return false;

  const errorPatterns = ['API Error:', 'not_found_error', 'authentication_error', 'invalid_request_error'];

  return errorPatterns.some(pattern => errorText.includes(pattern));
};

/**
 * Issue #1356: Check if a tool result indicates a usage limit was reached
 * This is separate from isApiError because usage limits return different fields
 * (limitReached, limitResetTime) and require different handling (exit loop, not retry).
 * @param {Object} toolResult - Tool execution result
 * @returns {boolean}
 */
export const isUsageLimitReached = toolResult => {
  if (!toolResult) return false;
  return toolResult.limitReached === true;
};

export default {
  checkPRMerged,
  checkPRClosed,
  cleanupPlaywrightMcpFolder,
  checkForUncommittedChanges,
  getUncommittedChangesDetails,
  executeToolIteration,
  buildAutoRestartInstructions,
  buildUncommittedChangesFeedback,
  isApiError,
  isUsageLimitReached,
};
