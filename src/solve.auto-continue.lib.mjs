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
const { QUIET_PROBE } = await import('./quiet-probe.lib.mjs'); // issue #2130: keep read-only probe payloads out of the attached log
const $ = wrapDollarWithGhRetry(__rawDollar$);
// Import shared library functions
const lib = await import('./lib.mjs');
const { log, cleanErrorMessage } = lib;

// Import exit handler
import { safeExit } from './exit-handler.lib.mjs';
import { exitCodeFromChildClose } from './session-status.lib.mjs';
import { isPrepareOnly } from './formal-ai.lib.mjs';

// Import branch name validation functions
const branchLib = await import('./solve.branch.lib.mjs');
const { getIssueBranchPrefix, matchesIssuePattern } = branchLib;

// Import GitHub-related functions
const githubLib = await import('./github.lib.mjs');
const { checkFileInBranch } = githubLib;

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
import { autoContinue, limitReset } from './config.lib.mjs';
import { formatAutoIterationLimit, hasReachedAutoIterationLimit, normalizeAutoIterationCounter, normalizeAutoIterationLimit } from './auto-iteration-limits.lib.mjs';
import { quietProbe } from './quiet-probe.lib.mjs'; // issue #4221: keep read-only probe answers out of the attached log
import { describeDeadSessionReuse, detectDeadPullRequestSession } from './solve.auto-continue.dead-session.lib.mjs'; // issue #4219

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

/**
 * Collect candidate PRs for an issue from two complementary sources, deduped by
 * PR number.
 *
 * Issue #1895: a pull request that targets a NON-default base branch (for
 * example a stacked sub-issue branch like `issue-47-...`, or any PR created with
 * `--base-branch <not-main>`) never appears in GitHub's `linked:issue` search,
 * because GitHub only registers closing references for PRs merged into the
 * repository's default branch. Relying on the `linked:issue` search alone makes
 * `--auto-continue` blind to those PRs and silently create a duplicate. We
 * therefore ALSO search by the deterministic `issue-{N}-{hash}` head-branch
 * name, which is a reliable signal regardless of which base branch the PR
 * targets. Source 1 (the legacy `linked:issue` search) is preserved so previous
 * linking behavior is unchanged; source 2 only ever adds PRs that source 1
 * would have missed.
 *
 * The two result sets are merged and deduped by PR number; callers still apply
 * `matchesIssuePattern` to reject any unrelated branch the search may surface.
 *
 * @param {Object} options
 * @param {Function} options.$ - command-stream `$` exec helper (injected for testability)
 * @param {string} options.owner
 * @param {string} options.repo
 * @param {string|number} options.issueNumber
 * @returns {Promise<Array<{number:number, createdAt?:string, headRefName?:string, isDraft?:boolean, state?:string}>>}
 */
export const collectIssuePrCandidates = async ({ $: dollar = $, owner, repo, issueNumber }) => {
  const candidates = new Map();
  const collect = result => {
    if (!result || result.code !== 0) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(result.stdout.toString().trim() || '[]');
    } catch {
      parsed = [];
    }
    for (const pr of parsed) {
      if (pr && pr.number !== undefined && pr.number !== null) {
        // Keep the first occurrence; the linked search runs first and both
        // sources return the same shape, so dedup order is irrelevant.
        if (!candidates.has(pr.number)) {
          candidates.set(pr.number, pr);
        }
      }
    }
  };

  // Source 1 (legacy behavior, preserved): PRs GitHub reports as linked.
  collect(await dollar`gh pr list --repo ${owner}/${repo} --search "linked:issue-${issueNumber}" --json number,createdAt,headRefName,isDraft,state --limit 10`);

  // Source 2 (issue #1895): PRs whose head branch matches this issue's naming
  // convention — reliably surfaces PRs targeting a non-default base branch.
  collect(await dollar`gh pr list --repo ${owner}/${repo} --search "head:${getIssueBranchPrefix(issueNumber)}" --json number,createdAt,headRefName,isDraft,state --limit 20`);

  return [...candidates.values()];
};

// Auto-continue logic: check for existing PRs if --auto-continue is enabled
export const checkExistingPRsForAutoContinue = async (argv, isIssueUrl, owner, repo, urlNumber) => {
  let isContinueMode = false;
  let prNumber = null;
  let prBranch = null;
  let issueNumber = null;

  if (argv.autoContinue && isIssueUrl) {
    issueNumber = urlNumber;
    await log(`🔍 Auto-continue enabled: Checking for existing PRs for issue #${issueNumber}...`);

    try {
      // Get all candidate PRs for this issue. Issue #1895: this includes PRs
      // targeting a non-default base branch (found by head-branch name), which
      // GitHub's `linked:issue` search omits.
      const prs = await collectIssuePrCandidates({ $, owner, repo, issueNumber });

      {
        if (prs.length > 0) {
          await log(`📋 Found ${prs.length} existing PR(s) for issue #${issueNumber}`);

          // Find PRs that are older than 24 hours
          const now = new Date();
          const twentyFourHoursAgo = new Date(now.getTime() - autoContinue.ageThresholdHours * 60 * 60 * 1000);

          for (const pr of prs) {
            const createdAt = new Date(pr.createdAt);
            const ageHours = Math.floor((now - createdAt) / (1000 * 60 * 60));

            await log(`  PR #${pr.number}: created ${ageHours}h ago (${pr.state}, ${pr.isDraft ? 'draft' : 'ready'})`);

            // Check if PR is open (not closed)
            if (pr.state === 'OPEN') {
              // CRITICAL: Validate that branch name matches the expected pattern for this issue
              // Branch naming convention: issue-{issueNumber}-{randomHash} (supports both 8-char legacy and 12-char new formats)
              if (!matchesIssuePattern(pr.headRefName, issueNumber)) {
                const expectedBranchPrefix = getIssueBranchPrefix(issueNumber);
                await log(`  PR #${pr.number}: Branch '${pr.headRefName}' doesn't match expected pattern '${expectedBranchPrefix}*' - skipping`);
                continue;
              }

              // Check if CLAUDE.md or .gitkeep exists in this PR branch
              // If neither exists, it means work was completed and files were removed
              const claudeMdExists = await checkFileInBranch(owner, repo, 'CLAUDE.md', pr.headRefName);
              const gitkeepExists = await checkFileInBranch(owner, repo, '.gitkeep', pr.headRefName);

              if (!claudeMdExists && !gitkeepExists) {
                await log(`✅ Auto-continue: Using PR #${pr.number} (CLAUDE.md/.gitkeep missing - work completed, branch: ${pr.headRefName})`);

                // Switch to continue mode immediately (don't wait 24 hours if both files are missing)
                isContinueMode = true;
                prNumber = pr.number;
                prBranch = pr.headRefName;
                if (argv.verbose) {
                  await log('   Continue mode activated: Auto-continue (initial commit files missing)', { verbose: true });
                  await log(`   PR Number: ${prNumber}`, { verbose: true });
                  await log(`   PR Branch: ${prBranch}`, { verbose: true });
                }
                break;
              } else if (createdAt < twentyFourHoursAgo) {
                await log(`✅ Auto-continue: Using PR #${pr.number} (created ${ageHours}h ago, branch: ${pr.headRefName})`);

                // Switch to continue mode
                isContinueMode = true;
                prNumber = pr.number;
                prBranch = pr.headRefName;
                if (argv.verbose) {
                  await log('   Continue mode activated: Auto-continue (24h+ old PR)', { verbose: true });
                  await log(`   PR Number: ${prNumber}`, { verbose: true });
                  await log(`   PR Branch: ${prBranch}`, { verbose: true });
                  await log(`   PR Age: ${ageHours} hours`, { verbose: true });
                }
                break;
              } else {
                // Issue #4219: a placeholder PR whose session is dead is not active.
                const verdict = await detectDeadPullRequestSession({ $, owner, repo, prNumber: pr.number });
                if (verdict.dead) {
                  await log(describeDeadSessionReuse(pr, verdict));
                  isContinueMode = true;
                  prNumber = pr.number;
                  prBranch = pr.headRefName;
                  break;
                }
                await log(`  PR #${pr.number}: CLAUDE.md exists, age ${ageHours}h < 24h - skipping`);
              }
            }
          }

          if (!isContinueMode) {
            await log('⏭️  No suitable PRs found (missing CLAUDE.md or older than 24h) - creating new PR as usual');
          }
        } else {
          await log(`📝 No existing PRs found for issue #${issueNumber} - creating new PR`);
        }
      }
    } catch (prSearchError) {
      reportError(prSearchError, {
        context: 'check_existing_pr_for_issue',
        owner,
        repo,
        issueNumber,
        operation: 'search_issue_prs',
      });
      await log(`⚠️  Warning: Could not search for existing PRs: ${prSearchError.message}`, { level: 'warning' });
      await log('   Continuing with normal flow...');
    }
  }

  return { isContinueMode, prNumber, prBranch, issueNumber };
};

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

      if (prResult.code !== 0 || !prResult.data) {
        await log('Error: Failed to get PR details', { level: 'error' });

        if (prResult.output.includes('Could not resolve to a PullRequest')) {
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
      const { resolvePullRequestPrimaryIssue } = await import('./issue-link-verification.lib.mjs');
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

  // Check for existing branches in the repository (main repo or fork)
  let existingBranches = [];

  if (argv.fork) {
    // When in fork mode, check for existing branches in the fork
    try {
      // Get current user to determine fork name
      const userResult = await $(QUIET_PROBE)`gh api user --jq .login`;
      if (userResult.code === 0) {
        const currentUser = userResult.stdout.toString().trim();
        // Determine fork name based on --prefix-fork-name-with-owner-name option
        const forkRepoName = argv.prefixForkNameWithOwnerName ? `${owner}-${repo}` : repo;
        const forkRepo = `${currentUser}/${forkRepoName}`;

        // Check if fork exists
        const forkCheckResult = await quietProbe($)`gh repo view ${forkRepo} --json name 2>/dev/null`;
        if (forkCheckResult.code === 0) {
          await log(`🔍 Fork mode: Checking for existing branches in ${forkRepo}...`);

          // List all branches in the fork that match the pattern issue-{issueNumber}-* (supports both 8-char and 12-char formats)
          const branchPattern = getIssueBranchPrefix(issueNumber);
          // Issue #2135: `mirror: false`. The list grows with the repository -
          // a repository worked on by the solver accumulates one branch per
          // issue - and only the matching ones are reported below.
          const branchListResult = await $(QUIET_PROBE)`gh api --paginate repos/${forkRepo}/branches --jq '.[].name'`;

          if (branchListResult.code === 0) {
            const allBranches = branchListResult.stdout
              .toString()
              .trim()
              .split('\n')
              .filter(b => b);
            existingBranches = allBranches.filter(branch => matchesIssuePattern(branch, issueNumber));

            if (existingBranches.length > 0) {
              await log(`📋 Found ${existingBranches.length} existing branch(es) in fork matching pattern '${branchPattern}*':`);
              for (const branch of existingBranches) {
                await log(`  • ${branch}`);
              }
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
    }
  } else {
    // NOT in fork mode - check for existing branches in the main repository
    try {
      await log(`🔍 Checking for existing branches in ${owner}/${repo}...`);

      // List all branches in the main repo that match the pattern issue-{issueNumber}-* (supports both 8-char and 12-char formats)
      const branchPattern = getIssueBranchPrefix(issueNumber);
      // Issue #2135: `mirror: false` - see the fork branch listing above.
      const branchListResult = await $(QUIET_PROBE)`gh api --paginate repos/${owner}/${repo}/branches --jq '.[].name'`;

      if (branchListResult.code === 0) {
        const allBranches = branchListResult.stdout
          .toString()
          .trim()
          .split('\n')
          .filter(b => b);
        existingBranches = allBranches.filter(branch => matchesIssuePattern(branch, issueNumber));

        if (existingBranches.length > 0) {
          await log(`📋 Found ${existingBranches.length} existing branch(es) in main repo matching pattern '${branchPattern}*':`);
          for (const branch of existingBranches) {
            await log(`  • ${branch}`);
          }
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
    }
  }

  // Keep the heads of active PRs out of the existing-branch fallback.
  const activePrBranches = new Set();
  try {
    // Get all candidate PRs for this issue. Issue #1895: this includes PRs
    // targeting a non-default base branch (found by head-branch name), which
    // GitHub's `linked:issue` search omits — critical so --auto-continue
    // detects and resumes the existing PR instead of creating a duplicate.
    const prs = await collectIssuePrCandidates({ $, owner, repo, issueNumber });

    {
      if (prs.length > 0) {
        await log(`📋 Found ${prs.length} existing PR(s) for issue #${issueNumber}`);

        // Find PRs that are older than 24 hours
        const now = new Date();
        const twentyFourHoursAgo = new Date(now.getTime() - autoContinue.ageThresholdHours * 60 * 60 * 1000);

        for (const pr of prs) {
          const createdAt = new Date(pr.createdAt);
          const ageHours = Math.floor((now - createdAt) / (1000 * 60 * 60));

          await log(`  PR #${pr.number}: created ${ageHours}h ago (${pr.state}, ${pr.isDraft ? 'draft' : 'ready'})`);

          // Check if PR is open (not closed)
          if (pr.state === 'OPEN') {
            // CRITICAL: Validate that branch name matches the expected pattern for this issue
            // Branch naming convention: issue-{issueNumber}-{randomHash} (supports both 8-char legacy and 12-char new formats)
            if (!matchesIssuePattern(pr.headRefName, issueNumber)) {
              const expectedBranchPrefix = getIssueBranchPrefix(issueNumber);
              await log(`  PR #${pr.number}: Branch '${pr.headRefName}' doesn't match expected pattern '${expectedBranchPrefix}*' - skipping`);
              continue;
            }

            // Check if CLAUDE.md or .gitkeep exists in this PR branch
            const claudeMdExists = await checkFileInBranch(owner, repo, 'CLAUDE.md', pr.headRefName);
            const gitkeepExists = await checkFileInBranch(owner, repo, '.gitkeep', pr.headRefName);

            if (!claudeMdExists && !gitkeepExists) {
              await log(`✅ Auto-continue: Using PR #${pr.number} (CLAUDE.md/.gitkeep missing - work completed, branch: ${pr.headRefName})`);

              // Switch to continue mode immediately (don't wait 24 hours if CLAUDE.md/.gitkeep is missing)
              if (argv.verbose) {
                await log('   Continue mode activated: Auto-continue (CLAUDE.md/.gitkeep missing)', { verbose: true });
                await log(`   PR Number: ${pr.number}`, { verbose: true });
                await log(`   PR Branch: ${pr.headRefName}`, { verbose: true });
              }

              return {
                isContinueMode: true,
                prNumber: pr.number,
                prBranch: pr.headRefName,
                issueNumber,
              };
            } else if (createdAt < twentyFourHoursAgo) {
              await log(`✅ Auto-continue: Using PR #${pr.number} (created ${ageHours}h ago, branch: ${pr.headRefName})`);

              if (argv.verbose) {
                await log('   Continue mode activated: Auto-continue (24h+ old PR)', { verbose: true });
                await log(`   PR Number: ${pr.number}`, { verbose: true });
                await log(`   PR Branch: ${pr.headRefName}`, { verbose: true });
                await log(`   PR Age: ${ageHours} hours`, { verbose: true });
              }

              return {
                isContinueMode: true,
                prNumber: pr.number,
                prBranch: pr.headRefName,
                issueNumber,
              };
            } else {
              // Issue #4219: a placeholder PR whose session is dead is not active.
              const verdict = await detectDeadPullRequestSession({ $, owner, repo, prNumber: pr.number });
              if (verdict.dead) {
                await log(describeDeadSessionReuse(pr, verdict));
                return { isContinueMode: true, prNumber: pr.number, prBranch: pr.headRefName, issueNumber };
              }
              activePrBranches.add(pr.headRefName);
              await log(`  PR #${pr.number}: CLAUDE.md/.gitkeep exists, age ${ageHours}h < 24h - skipping`);
            }
          }
        }
      }
    }
  } catch (prSearchError) {
    reportError(prSearchError, {
      context: 'check_existing_pr_with_claude',
      owner,
      repo,
      issueNumber,
      operation: 'search_pr_with_claude_md',
    });
    await log(`⚠️  Warning: Could not search for existing PRs: ${prSearchError.message}`, { level: 'warning' });
    await log('   Continuing with normal flow...');
  }

  const reusableBranches = existingBranches.filter(branch => !activePrBranches.has(branch));
  if (reusableBranches.length > 0) {
    const selectedBranch = reusableBranches.sort().at(-1);

    const repoType = argv.fork ? 'fork' : 'main repo';
    await log(`✅ Using existing branch from ${repoType}: ${selectedBranch}`);
    await log(`   Found ${reusableBranches.length} eligible matching branch(es)`);

    // Check if there's a PR for this branch (including merged/closed PRs)
    try {
      const prForBranchResult = await quietProbe($)`gh pr list --repo ${owner}/${repo} --head ${selectedBranch} --state all --json number,state --limit 10`;
      if (prForBranchResult.code === 0) {
        const prsForBranch = JSON.parse(prForBranchResult.stdout.toString().trim() || '[]');
        if (prsForBranch.length > 0) {
          // Check if any PR is MERGED or CLOSED
          const mergedOrClosedPr = prsForBranch.find(pr => pr.state === 'MERGED' || pr.state === 'CLOSED');
          if (mergedOrClosedPr) {
            await log(`   Branch ${selectedBranch} has a ${mergedOrClosedPr.state} PR #${mergedOrClosedPr.number} - cannot reuse`);
            if (!isPrepareOnly(argv)) await log(`   Will create a new branch for issue #${issueNumber}`);
            return { isContinueMode: false, issueNumber };
          }

          // All PRs are OPEN - find the first open PR
          const openPr = prsForBranch.find(pr => pr.state === 'OPEN');
          if (openPr) {
            await log(`   Existing open PR found: #${openPr.number}`);
            return {
              isContinueMode: true,
              prNumber: openPr.number,
              prBranch: selectedBranch,
              issueNumber,
            };
          }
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
      // If we can't check for PR, still continue with the branch
      await log(`⚠️  Warning: Could not check for existing PR for branch: ${prCheckError.message}`, {
        level: 'warning',
      });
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
