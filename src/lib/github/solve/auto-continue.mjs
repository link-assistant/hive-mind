#!/usr/bin/env node
import { confirmedCommand } from '../../runtime/exec-receipt.mjs';
import { randomInt } from 'node:crypto';
import { forkDestination, forkRepositoryName } from '../repositories/repository-names.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';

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
const { wrapDollarWithGhRetry } = await import('../rate-limit.mjs');
const { QUIET_PROBE } = await import('../../runtime/quiet-probe.mjs'); // issue #2130: keep read-only probe payloads out of the attached log
const $ = wrapDollarWithGhRetry(__rawDollar$);
// Import shared library functions
const lib = await import('../../../lib.mjs');
const { log, cleanErrorMessage } = lib;

// Import exit handler
import { safeExit } from '../../runtime/exit-handler.mjs';
import { exitCodeFromChildClose } from '../../sessions/status.mjs';
import { isPrepareOnly } from '../../formal-ai/index.mjs';

// Import branch name validation functions
const branchLib = await import('../repositories/branch.mjs');
const { matchesIssuePattern } = branchLib;

// Import GitHub-related functions
const githubLib = await import('../index.mjs');
import { openPullsForIssue } from '../pulls/open-for-issue.mjs';

// Import validation functions for time parsing
import * as validation from '../../cli/solve/validation.mjs';

// Import usage limit formatting functions
// See: https://github.com/link-assistant/hive-mind/issues/1152
const usageLimitLib = await import('../../limits/usage-limit.mjs');
const { formatResetTimeWithRelative } = usageLimitLib;

// Import Sentry integration
const sentryLib = await import('../../telemetry/sentry.mjs');
const { reportError } = sentryLib;

// Import configuration
import { limitReset } from '../../config/config.mjs';
import { formatAutoIterationLimit, hasReachedAutoIterationLimit, normalizeAutoIterationCounter, normalizeAutoIterationLimit } from '../../automation/auto-iteration-limits.mjs';
import { quietProbe } from '../../runtime/quiet-probe.mjs'; // issue #4221: keep read-only probe answers out of the attached log

// Issue #1574: Interruptible sleep so CTRL+C is never blocked by a lingering timer
const { interruptibleSleep, parkIfShuttingDown } = await import('../../runtime/interruptible-sleep.mjs');

// Issue #1886: cumulative Anthropic cost carried across cross-process resumes
const { getCumulativeAnthropicCost } = await import('../../agents/claude/pricing/cost-accumulator.mjs');

// Issue #3190: carry every original option through the auto-resume/auto-restart relaunch
const { getPreservedSolveCliArgs, SOLVE_AUTO_RELAUNCH_CONTROLLED_OPTIONS } = await import('../../cli/solve/forwarded-args.mjs');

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
    const baseWaitMs = resetTime ? calculateWaitTime(resetTime, timezone) : 60000;

    // Add buffer time after limit reset to account for server time differences
    // Default: 10 minutes (configurable via HIVE_MIND_LIMIT_RESET_BUFFER_MS)
    // See: https://github.com/link-assistant/hive-mind/issues/1152
    // See: https://github.com/link-assistant/hive-mind/issues/1236
    const bufferMs = limitReset.bufferMs;

    // Add random jitter to avoid thundering herd problem when multiple instances
    // wait for the same limit reset time and all resume simultaneously
    // Default: random 0-5 minutes (configurable via HIVE_MIND_LIMIT_RESET_JITTER_MS)
    // See: https://github.com/link-assistant/hive-mind/issues/1236
    const watchAccess = argv.tool === 'codex';
    const jitterMs = !watchAccess && limitReset.jitterMs > 0 ? randomInt(Math.min(limitReset.jitterMs, 2 ** 48 - 1)) : 0;
    const bufferMinutes = Math.round(bufferMs / 60000);
    const jitterSeconds = Math.round(jitterMs / 1000);

    // Format reset time with relative time and UTC for better user understanding
    // See: https://github.com/link-assistant/hive-mind/issues/1152
    const formattedResetTime = resetTime ? formatResetTimeWithRelative(resetTime, timezone) : 'unknown';

    const { emitSolveProgress } = await import('../../cli/solve/progress.mjs');
    emitSolveProgress({ phase: watchAccess ? 'verifying' : 'waiting-limits', provider: argv.tool, since: new Date().toISOString(), timezone: resetTime ? 'UTC' : undefined, resetAt: resetTime ? new Date(Date.now() + baseWaitMs).toISOString() : undefined, nextCheck: new Date(Date.now() + (watchAccess ? Math.min(60000, baseWaitMs) : baseWaitMs + bufferMs + jitterMs)).toISOString(), reason: 'usage-limit' });
    if (watchAccess) {
      await log(`⏰ Waiting for verified Codex access. Reset check scheduled for ${formattedResetTime}.`);
      const { waitForCodexAccess } = await import('../../../codex-state/limit-recovery.mjs');
      const decision = await waitForCodexAccess({ sessionId, iteration: currentAutoResumeIteration, waitMs: baseWaitMs, resetKnown: Boolean(resetTime), log });
      if (decision !== 'resume') {
        await parkIfShuttingDown(log, reason => `🛑 ${reason} received — not resuming the session`);
        return await safeExit(decision === 'duplicate' ? 0 : 130, 'Codex wait cancelled or already claimed');
      }
    } else {
      const waitMs = baseWaitMs + bufferMs + jitterMs;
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
    }
    // Issue #4048: never resume a session while the interrupt handler is shutting down.
    await parkIfShuttingDown(log, reason => `🛑 ${reason} received — not resuming the session`);

    emitSolveProgress({ phase: 'resuming', provider: argv.tool, reason: watchAccess ? 'verified-access' : 'reset-timer' });
    const actionType = isRestart ? 'Restarting' : 'Resuming';
    await log(watchAccess ? `✅ Codex access verified. ${actionType} session...` : `\n✅ Limit reset time reached (+ ${bufferMinutes} min buffer + ${jitterSeconds}s jitter)! ${actionType} session...`);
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

    await (await import('../../../recovery/ownership.mjs')).releaseBeforeAutoContinue();
    const child = childProcess.spawn('node', resumeArgs, {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: (await import('../comments/session-changes.mjs')).resumeRunEnvironment(),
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
      await log(`../../../solve.mjs "${issueUrl}" --resume ${sessionId} --working-directory "${tempDir}"`);
    } else {
      await log(`../../../solve.mjs "${issueUrl}" --resume ${sessionId}`);
    }
    await safeExit(1, 'Auto-continue failed');
  }
};

export const collectIssuePrCandidates = options => openPullsForIssue({ $, ...options });

export async function checkExistingPRsForAutoContinue(argv, isIssueUrl, owner, repo, issueNumber) {
  if (!argv.autoContinue || !isIssueUrl) return { isContinueMode: false };
  const prs = await collectIssuePrCandidates({ owner, repo, issueNumber });
  if (!prs.length) return { isContinueMode: false, issueNumber };
  const [pr] = prs;
  if (!pr.headRefName) throw new Error(`Cannot determine branch for open PR #${pr.number}`);
  if (prs.length > 1) await log(`Open PRs for #${issueNumber}: ${prs.map(item => '#' + item.number).join(', ')}. Selecting the lowest PR number.`);
  await log(`✅ Auto-continue: Using PR #${pr.number} (continuing existing branch: ${pr.headRefName})`);
  return { isContinueMode: true, prNumber: pr.number, prBranch: pr.headRefName, issueNumber };
}

// Process PR URL mode and extract issue information
export const processPRMode = async (isPrUrl, urlNumber, owner, repo, argv) => {
  let isContinueMode = false;
  let prNumber = null;
  let prBranch = null;
  let issueNumber = null;
  let mergeStateStatus = null;
  let isForkPR = false;

  if (isPrUrl) {
    isContinueMode = true;
    prNumber = urlNumber;

    await log(`🔄 Continue mode: Working with PR #${prNumber}`);
    if (argv.verbose) {
      await log('   Continue mode activated: PR URL provided directly', { verbose: true });
      await log(`   PR Number set to: ${prNumber}`, { verbose: true });
      await log('   Will fetch PR details and linked issue', { verbose: true });
    }

    // Get PR details to find the linked issue and branch
    try {
      const prResult = await githubLib.ghPrView({
        prNumber,
        owner,
        repo,
        jsonFields: 'headRefName,body,number,mergeStateStatus,headRepositoryOwner',
      });

      if (!confirmedCommand(prResult) || prResult.data?.number !== Number(prNumber) || !prResult.data.headRefName) {
        await log('Error: Failed to get PR details', { level: 'error' });

        if (prResult.output?.includes('Could not resolve to a PullRequest')) {
          await githubLib.handlePRNotFoundError({
            prNumber,
            owner,
            repo,
            argv,
            shouldAttachLogs: argv.attachLogs || argv['attach-logs'],
          });
        } else {
          await log(`Error: ${prResult.stderr?.toString() || 'Unknown error'}`, { level: 'error' });
        }

        await safeExit(1, 'Auto-continue failed');
      }

      const prData = prResult.data;
      prBranch = prData.headRefName;
      mergeStateStatus = prData.mergeStateStatus;

      // Check if this is a fork PR
      isForkPR = prData.headRepositoryOwner && prData.headRepositoryOwner.login !== owner;

      await log(`📝 PR branch: ${prBranch}`);

      // Extract issue number from PR body using GitHub linking detection library
      // This ensures we only detect actual GitHub-recognized linking keywords
      const prBody = prData.body || '';
      // Issue #2563: the branch name is a hint, the description's same-repository closing reference wins over a foreign or missing branch issue.
      const { resolvePullRequestPrimaryIssue } = await import('../issues/issue-link-verification.mjs');
      const extractedIssueNumber = await resolvePullRequestPrimaryIssue({ owner, repo, body: prBody, branch: prBranch, log });

      if (extractedIssueNumber) {
        issueNumber = extractedIssueNumber;
        await log(`🔗 Found linked issue #${issueNumber}`);
      } else {
        // If no linked issue found, we can still continue but warn
        await log('⚠️  Warning: No linked issue found in PR body', { level: 'warning' });
        await log('   The PR should contain "Fixes #123" or similar to link an issue', { level: 'warning' });
        // A PR number is not an issue identity. Preserve PR-only workflows.
        issueNumber = null;
      }
    } catch (error) {
      reportError(error, {
        context: 'process_pr_in_auto_continue',
        prNumber,
        operation: 'process_pr_for_continuation',
      });
      await log(`Error: Failed to process PR: ${cleanErrorMessage(error)}`, { level: 'error' });
      await safeExit(1, 'Auto-continue failed');
    }
  }

  return { isContinueMode, prNumber, prBranch, issueNumber, mergeStateStatus, isForkPR };
};

// Process auto-continue logic for issue URLs
export const processAutoContinueForIssue = async (argv, isIssueUrl, urlNumber, owner, repo) => {
  if (!argv.autoContinue || !isIssueUrl) {
    return { isContinueMode: false };
  }

  const issueNumber = urlNumber;
  await log(`🔍 Auto-continue enabled: Checking for existing PRs for issue #${issueNumber}...`);

  const existing = await checkExistingPRsForAutoContinue(argv, isIssueUrl, owner, repo, issueNumber);
  if (existing.isContinueMode) return existing;

  // Check for existing branches in the repository (main repo or fork)
  let existingBranches = [];

  if (argv.fork) {
    // When in fork mode, check for existing branches in the fork
    try {
      // Get current user to determine fork name
      const userResult = await $(QUIET_PROBE)`gh api user --jq .login`;
      if (confirmedCommand(userResult)) {
        const currentUser = forkDestination(userResult.stdout.toString().trim());
        // Determine fork name based on --prefix-fork-name-with-owner-name option
        const forkRepoName = forkRepositoryName(owner, repo, argv?.prefixForkNameWithOwnerName);
        const forkRepo = `${currentUser}/${forkRepoName}`;

        // Check if fork exists
        const forkCheckResult = await quietProbe($)`gh repo view ${forkRepo} --json name 2>/dev/null`;
        if (confirmedCommand(forkCheckResult)) {
          await log(`🔍 Fork mode: Checking for existing branches in ${forkRepo}...`);

          // List all branches in the fork matching the exact issue branch or a suffixed variant
          // Issue #2135: `mirror: false`. The list grows with the repository -
          // a repository worked on by the solver accumulates one branch per
          // issue - and only the matching ones are reported below.
          const branchListResult = await $(QUIET_PROBE)`gh api --paginate repos/${forkRepo}/branches --jq '.[].name'`;

          if (!confirmedCommand(branchListResult)) throw new Error('Branch listing failed');
          const allBranches = branchListResult.stdout
            .toString()
            .trim()
            .split('\n')
            .filter(b => b);
          existingBranches = allBranches.filter(branch => matchesIssuePattern(branch, issueNumber));

          if (existingBranches.length > 0) {
            await log(`📋 Found ${existingBranches.length} existing branch(es) in fork for issue #${issueNumber}:`);
            for (const branch of existingBranches) {
              await log(`  • ${branch}`);
            }
          }
        }
      }
    } catch (forkBranchError) {
      reportError(forkBranchError, {
        context: 'check_fork_branches',
        owner,
        repo,
        issueNumber,
        operation: 'search_fork_branches',
      });
      await log(`⚠️  Warning: Could not check for existing branches in fork: ${forkBranchError.message}`, {
        level: 'warning',
      });
      throw new Error('Could not verify existing issue branches', { cause: forkBranchError });
    }
  } else {
    // NOT in fork mode - check for existing branches in the main repository
    try {
      await log(`🔍 Checking for existing branches in ${owner}/${repo}...`);

      // List all branches in the main repo matching the exact issue branch or a suffixed variant
      // Issue #2135: `mirror: false` - see the fork branch listing above.
      const branchListResult = await $(QUIET_PROBE)`gh api --paginate repos/${owner}/${repo}/branches --jq '.[].name'`;

      if (!confirmedCommand(branchListResult)) throw new Error('Branch listing failed');
      const allBranches = branchListResult.stdout
        .toString()
        .trim()
        .split('\n')
        .filter(b => b);
      existingBranches = allBranches.filter(branch => matchesIssuePattern(branch, issueNumber));

      if (existingBranches.length > 0) {
        await log(`📋 Found ${existingBranches.length} existing branch(es) in main repo for issue #${issueNumber}:`);
        for (const branch of existingBranches) {
          await log(`  • ${branch}`);
        }
      }
    } catch (mainBranchError) {
      reportError(mainBranchError, {
        context: 'check_main_repo_branches',
        owner,
        repo,
        issueNumber,
        operation: 'search_main_repo_branches',
      });
      await log(`⚠️  Warning: Could not check for existing branches in main repo: ${mainBranchError.message}`, {
        level: 'warning',
      });
      throw new Error('Could not verify existing issue branches', { cause: mainBranchError });
    }
  }

  if (existingBranches.length > 0) {
    const selectedBranch = existingBranches.sort().at(-1);

    const repoType = argv.fork ? 'fork' : 'main repo';
    await log(`✅ Using existing branch from ${repoType}: ${selectedBranch}`);
    await log(`   Found ${existingBranches.length} eligible matching branch(es)`);

    // Check if there's a PR for this branch (including merged/closed PRs)
    try {
      const prForBranchResult = await quietProbe($)`gh pr list --repo ${owner}/${repo} --head ${selectedBranch} --state all --json number,state --limit 10`;
      if (!confirmedCommand(prForBranchResult)) throw new Error('Could not verify branch pull requests');
      const prsForBranch = JSON.parse(prForBranchResult.stdout.toString());
      if (!Array.isArray(prsForBranch) || prsForBranch.some(pr => !Number.isSafeInteger(pr?.number) || pr.number < 1 || !['OPEN', 'CLOSED', 'MERGED'].includes(pr.state))) throw new Error('Invalid branch pull requests');
      if (prsForBranch.length > 0) {
        // A PR may have opened since the initial repository-wide lookup.
        const openPr = prsForBranch.filter(pr => pr.state === 'OPEN').sort((a, b) => a.number - b.number)[0];
        if (openPr) {
          await log(`   Existing open PR found: #${openPr.number}`);
          return {
            isContinueMode: true,
            prNumber: openPr.number,
            prBranch: selectedBranch,
            issueNumber,
          };
        }
        // Check if any PR is MERGED or CLOSED
        const mergedOrClosedPr = prsForBranch.find(pr => pr.state === 'MERGED' || pr.state === 'CLOSED');
        if (mergedOrClosedPr) {
          await log(`   Branch ${selectedBranch} has a ${mergedOrClosedPr.state} PR #${mergedOrClosedPr.number} - cannot reuse`);
          if (!isPrepareOnly(argv)) await log(`   Will create a new branch for issue #${issueNumber}`);
          return { isContinueMode: false, issueNumber };
        }
      }
    } catch (prCheckError) {
      reportError(prCheckError, {
        context: 'check_pr_for_existing_branch',
        owner,
        repo,
        selectedBranch,
        operation: 'search_pr_for_branch',
      });
      throw new Error('Could not verify branch pull requests before reuse', { cause: prCheckError });
    }

    // No PR exists yet for this branch, but we can still use the branch
    if (!isPrepareOnly(argv)) await log('   No existing PR for this branch - will create PR from existing branch');

    return {
      isContinueMode: true,
      prNumber: null, // No PR yet
      prBranch: selectedBranch,
      issueNumber,
    };
  }

  await log(`📝 No reusable PR or branch found for issue #${issueNumber}${isPrepareOnly(argv) ? '' : ' - creating new PR'}`);
  return { isContinueMode: false, issueNumber };
};
