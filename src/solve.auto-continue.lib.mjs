#!/usr/bin/env node
import { ensureUseM } from './use-m-bootstrap.lib.mjs';

// Session continuation module for solve command
// Handles session resumption, PR detection, and limit reset waiting
// Extracted from solve.mjs to keep files under 1500 lines

// Use use-m to dynamically import modules for cross-runtime compatibility
// Check if use is already defined globally (when imported from solve.mjs)
// If not, fetch it (when running standalone)
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const use = globalThis.use;

// Use command-stream for consistent $ behavior across runtimes
const { $: __rawDollar$ } = await use('command-stream');
const { wrapDollarWithGhRetry } = await import('./github-rate-limit.lib.mjs');
const $ = wrapDollarWithGhRetry(__rawDollar$);
// Import shared library functions
const lib = await import('./lib.mjs');
const { log, cleanErrorMessage } = lib;

// Import exit handler
import { safeExit } from './exit-handler.lib.mjs';
import { exitCodeFromChildClose } from './session-status.lib.mjs';
import { listIssueBranches, listIssueBranchPullRequests, listOpenIssuePullRequests, selectIssueBranch } from './solve.issue-branch.lib.mjs';

// Import validation functions for time parsing
import * as validation from './solve.validation.lib.mjs';

// Import usage limit formatting functions
// See: https://github.com/link-assistant/hive-mind/issues/1152
const usageLimitLib = await import('./usage-limit.lib.mjs');
const { formatResetTimeWithRelative } = usageLimitLib;

// Import Sentry integration
const sentryLib = await import('./sentry.lib.mjs');
const { reportError } = sentryLib;

// Import configuration
import { limitReset } from './config.lib.mjs';
import { formatAutoIterationLimit, hasReachedAutoIterationLimit, normalizeAutoIterationCounter, normalizeAutoIterationLimit } from './auto-iteration-limits.lib.mjs';

// Issue #1574: Interruptible sleep so CTRL+C is never blocked by a lingering timer
const { interruptibleSleep, parkIfShuttingDown } = await import('./interruptible-sleep.lib.mjs');

// Issue #1886: cumulative Anthropic cost carried across cross-process resumes
const { getCumulativeAnthropicCost } = await import('./anthropic-cost-accumulator.lib.mjs');

// Issue #3190: carry every original option through the auto-resume/auto-restart relaunch
const { getPreservedSolveCliArgs, SOLVE_AUTO_RELAUNCH_CONTROLLED_OPTIONS } = await import('./solve.forwarded-args.lib.mjs');

const { calculateWaitTime } = validation;

/**
 * Format time duration in days:hours:minutes:seconds
 * @param {number} ms - Milliseconds
 * @returns {string} - Formatted time string (e.g., "0:02:15:30")
 */
const formatWaitTime = ms => {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  const s = seconds % 60;
  const m = minutes % 60;
  const h = hours % 24;

  return `${days}:${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
};

// Auto-continue function that waits until limit resets
// tempDir parameter is required for passing --working-directory to the resumed session
// (Claude Code sessions are stored per-working-directory, so resume must use same directory)
// isRestart parameter distinguishes between resume (maintains context) and restart (fresh start)
// See: https://github.com/link-assistant/hive-mind/issues/1152
export const autoContinueWhenLimitResets = async (issueUrl, sessionId, argv, shouldAttachLogs, tempDir = null, isRestart = false) => {
  try {
    const maxAutoResumeIterations = normalizeAutoIterationLimit(argv.autoResumeMaxIterations);
    const currentAutoResumeIteration = normalizeAutoIterationCounter(argv.autoResumeIteration);

    if (hasReachedAutoIterationLimit(currentAutoResumeIteration, maxAutoResumeIterations)) {
      await log(`\n⚠️  Auto-${isRestart ? 'restart' : 'resume'} limit reached: ${currentAutoResumeIteration}/${formatAutoIterationLimit(maxAutoResumeIterations)}`);
      await safeExit(1, `Auto-${isRestart ? 'restart' : 'resume'} limit reached`);
    }

    const nextAutoResumeIteration = currentAutoResumeIteration + 1;
    const resetTime = global.limitResetTime;
    const timezone = global.limitTimezone || null;
    const baseWaitMs = calculateWaitTime(resetTime, timezone);

    // Add buffer time after limit reset to account for server time differences
    // Default: 10 minutes (configurable via HIVE_MIND_LIMIT_RESET_BUFFER_MS)
    // See: https://github.com/link-assistant/hive-mind/issues/1152
    // See: https://github.com/link-assistant/hive-mind/issues/1236
    const bufferMs = limitReset.bufferMs;

    // Add random jitter to avoid thundering herd problem when multiple instances
    // wait for the same limit reset time and all resume simultaneously
    // Default: random 0-5 minutes (configurable via HIVE_MIND_LIMIT_RESET_JITTER_MS)
    // See: https://github.com/link-assistant/hive-mind/issues/1236
    const jitterMs = Math.floor(Math.random() * limitReset.jitterMs);
    const totalBufferMs = bufferMs + jitterMs;
    const waitMs = baseWaitMs + totalBufferMs;
    const bufferMinutes = Math.round(bufferMs / 60000);
    const jitterSeconds = Math.round(jitterMs / 1000);

    // Format reset time with relative time and UTC for better user understanding
    // See: https://github.com/link-assistant/hive-mind/issues/1152
    const formattedResetTime = formatResetTimeWithRelative(resetTime, timezone);

    await log(`\n⏰ Waiting until ${formattedResetTime} + ${bufferMinutes} min buffer + ${jitterSeconds}s jitter for limit to reset...`);
    await log(`   Wait time: ${formatWaitTime(waitMs)} (includes ${bufferMinutes} min buffer + ${jitterSeconds}s random jitter)`);
    await log(`   Current time: ${new Date().toLocaleTimeString()}`);

    // Show countdown every 30 minutes for long waits, every minute for short waits
    const countdownInterval = waitMs > 30 * 60 * 1000 ? 30 * 60 * 1000 : 60 * 1000;
    let remainingMs = waitMs;

    const countdownTimer = setInterval(async () => {
      remainingMs -= countdownInterval;
      if (remainingMs > 0) {
        await log(`⏳ Time remaining: ${formatWaitTime(remainingMs)} until ${formattedResetTime}`);
      }
    }, countdownInterval);

    // Wait until reset time
    await interruptibleSleep(waitMs);
    clearInterval(countdownTimer);
    // Issue #4048: never resume a session while the interrupt handler is shutting down.
    await parkIfShuttingDown(log, reason => `🛑 ${reason} received — not resuming the session`);

    const actionType = isRestart ? 'Restarting' : 'Resuming';
    await log(`\n✅ Limit reset time reached (+ ${bufferMinutes} min buffer + ${jitterSeconds}s jitter)! ${actionType} session...`);
    await log(`   Current time: ${new Date().toLocaleTimeString()}`);
    await log(`   Auto-${isRestart ? 'restart' : 'resume'} iteration: ${maxAutoResumeIterations === 0 ? nextAutoResumeIteration : `${nextAutoResumeIteration}/${maxAutoResumeIterations}`}`);

    // Recursively call the solve script
    // For resume: use --resume with session ID to maintain context
    // For restart: don't use --resume to start fresh
    // See: https://github.com/link-assistant/hive-mind/issues/1152
    const childProcess = await import('child_process');

    // Build the resume/restart command
    const resumeArgs = [
      process.argv[1], // solve.mjs path
      issueUrl,
    ];

    // Only include --resume if this is a true resume (not a restart)
    if (!isRestart && sessionId) {
      resumeArgs.push('--resume', sessionId);
      await log(`🔄 Session will be RESUMED with session ID: ${sessionId}`);
    } else {
      await log(`🔄 Session will be RESTARTED (fresh start without previous context)`);
    }

    // Issue #2123: the resumed/restarted process is launched with the ISSUE url, so without
    // --auto-continue it would not enter continue mode, would not find the existing PR, and
    // therefore would never convert that PR back to draft (nor post the auto-resume/auto-restart
    // session comment). Preserve the flag so the new session attaches to the same PR.
    if (argv.autoContinue) {
      resumeArgs.push('--auto-continue');
    }

    // Preserve auto-resume/auto-restart flag for subsequent limit hits
    if (argv.autoResumeOnLimitReset) {
      resumeArgs.push('--auto-resume-on-limit-reset');
    }
    if (argv.autoRestartOnLimitReset) {
      resumeArgs.push('--auto-restart-on-limit-reset');
    }
    resumeArgs.push('--auto-resume-iteration', String(nextAutoResumeIteration));
    resumeArgs.push('--auto-resume-max-iterations', String(maxAutoResumeIterations));

    // Issue #1886: carry the cumulative Anthropic cost into the resumed process.
    // The resumed run reads the same session JSONL (full session, all runs), so
    // its public-pricing estimate spans every run; without this the resumed
    // run's "Calculated by Anthropic" figure would cover only its own process
    // and disagree with the full-session public estimate (the -31.66% gap in
    // issue #1886). getCumulativeAnthropicCost() already includes this run's
    // cost folded in at the runClaude return, plus anything carried from prior
    // iterations via --previous-anthropic-cost.
    const carriedAnthropicCost = getCumulativeAnthropicCost();
    // Issue #2056: only a real resume reads the same transcript and belongs to
    // the same cost scope. A configured auto-restart deliberately starts a
    // fresh Claude session, so carrying the old cost would recreate the exact
    // cross-session overcount reported in the issue.
    if (!isRestart && carriedAnthropicCost > 0) {
      resumeArgs.push('--previous-anthropic-cost', String(carriedAnthropicCost));
      await log(`💰 Carrying forward cumulative Anthropic cost: $${carriedAnthropicCost.toFixed(6)} (issue #1886)`, { verbose: true });
    }

    // Pass session type for proper comment differentiation
    // See: https://github.com/link-assistant/hive-mind/issues/1152
    const sessionType = isRestart ? 'auto-restart' : 'auto-resume';
    resumeArgs.push('--session-type', sessionType);

    // Options whose live value may differ from the command line (the model can
    // switch to a fallback mid-run, attach-logs is resolved at runtime).
    if (argv.tool && argv.tool !== 'claude') resumeArgs.push('--tool', argv.tool);
    if (argv.model) resumeArgs.push('--model', argv.model);
    // Issue #2037: an implicit fallback is recomputed by the child from --model;
    // forwarding it would turn it into an explicit pin.
    if (argv.fallbackModel && argv._fallbackModelExplicit) resumeArgs.push('--fallback-model', argv.fallbackModel);
    if (argv.verbose) resumeArgs.push('--verbose');
    if (argv.fork) resumeArgs.push('--fork');
    if (shouldAttachLogs) resumeArgs.push('--attach-logs');

    // Issue #3190: replay EVERY other option from the original command line.
    // The old allowlist above silently dropped --auto-merge, --think,
    // --language, --disable-report-issue, --no-tool-check, ... so the resumed
    // session ran with different settings than the user requested.
    const preservedArgs = getPreservedSolveCliArgs({ exclude: SOLVE_AUTO_RELAUNCH_CONTROLLED_OPTIONS });
    resumeArgs.push(...preservedArgs);
    await log(`🧷 Preserved original options (issue #3190): ${preservedArgs.length > 0 ? preservedArgs.join(' ') : '(none)'}`, { verbose: true });

    // CRITICAL: Pass --working-directory to ensure Claude Code session resume works correctly
    // Claude Code stores sessions per working directory, so resume MUST use the same directory
    // Without this, resume creates a NEW temp directory and session is not found
    if (tempDir) {
      resumeArgs.push('--working-directory', tempDir);
      await log(`📂 Using working directory for session continuity: ${tempDir}`);
    } else if (!isRestart) {
      await log(`⚠️  Warning: No working directory specified - session resume may fail`);
      await log(`   Claude Code sessions are stored per-directory, consider using --working-directory`);
    }

    await log(`\n🔄 Executing: ${resumeArgs.join(' ')}`);

    // Execute the resume command
    const child = childProcess.spawn('node', resumeArgs, {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: process.env,
    });

    // Issue #1571: Await child process exit to prevent parent from continuing
    // to post "Solution Draft Log" and "Ready to merge" comments before the
    // resumed session starts. Without this await, the parent process would
    // return from this function and continue executing verifyResults() and
    // startAutoRestartUntilMergeable(), causing confusing comment ordering.
    await new Promise(resolve => {
      child.on('close', (code, signal) => {
        // Issue #2408: a signal death has code null, and process.exit(null)
        // exits 0 — the bot would then never see the OOM kill of the child.
        const exitCode = exitCodeFromChildClose(code, signal);
        if (signal) console.error(`❌ Resumed solve process was killed by ${signal}; exiting with ${exitCode}`);
        process.exit(exitCode);
        resolve(); // Won't be reached due to process.exit, but included for completeness
      });
    });
  } catch (error) {
    reportError(error, {
      context: 'auto_continue_with_command',
      issueUrl,
      sessionId,
      operation: 'auto_continue_execution',
    });
    await log(`\n❌ Auto-continue failed: ${cleanErrorMessage(error)}`, { level: 'error' });
    await log('\n🔄 Manual resume command:');
    if (tempDir) {
      await log(`./solve.mjs "${issueUrl}" --resume ${sessionId} --working-directory "${tempDir}"`);
    } else {
      await log(`./solve.mjs "${issueUrl}" --resume ${sessionId}`);
    }
    await safeExit(1, 'Auto-continue failed');
  }
};

// An explicit fork is resolved by repository setup, which can fall back to the
// alternate fork name. Discover that fork's issue refs after the clone.
export const processAutoContinueForIssue = async (argv, isIssueUrl, issueNumber, owner, repo, { headRepository = argv.fork ? null : `${owner}/${repo}`, upstreamOnly = false } = {}) => {
  if (!isIssueUrl || !headRepository) return { isContinueMode: false };

  const repository = `${owner}/${repo}`;
  await log(`🔍 Checking issue #${issueNumber} for reusable pull requests and branches in ${headRepository}...`);
  const openPullRequests = await listOpenIssuePullRequests({ $, repository, issueNumber });
  const eligible = openPullRequests.filter(pr => pr.repository && (!(argv.fork || upstreamOnly) || pr.repository.toLowerCase() === headRepository.toLowerCase()));
  if (!eligible.length && openPullRequests.length) return { isContinueMode: false, issueNumber, occupiedPr: openPullRequests[0] };
  const branches = eligible.length ? [] : await listIssueBranches({ $, repository: headRepository, issueNumber });
  const getHistory = branch => listIssueBranchPullRequests({ $, repository, headRepository, branch });
  const selection = await selectIssueBranch({ issueNumber, headRepository, branches, openPullRequests: eligible, getHistory, log });
  if (selection.newBranch) return { isContinueMode: false, issueNumber, newBranch: selection.branch };
  if (selection.pullRequest && argv.autoContinue === false) return { isContinueMode: false, issueNumber, occupiedPr: selection.pullRequest };

  await log(`✅ Reusing ${selection.pullRequest ? `pull request #${selection.pullRequest.number} on ` : 'existing branch '}${selection.branch}`);
  return { isContinueMode: true, issueNumber, prNumber: selection.pullRequest?.number ?? null, prBranch: selection.branch };
};
