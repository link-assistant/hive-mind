#!/usr/bin/env node
import { ensureUseM } from './use-m-bootstrap.lib.mjs';

/**
 * Watch mode module for solve.mjs
 * Monitors for feedback continuously and restarts when changes are detected
 *
 * Uses shared utilities from solve.restart-shared.lib.mjs for common functions.
 */

// Check if use is already defined globally (when imported from solve.mjs)
// If not, fetch it (when running standalone)
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const use = globalThis.use;

// Use command-stream for consistent $ behavior across runtimes
const { $: __rawDollar$ } = await use('command-stream');
import { wrapDollarWithGhRetry } from './github-rate-limit.lib.mjs';
const $ = wrapDollarWithGhRetry(__rawDollar$);
// Import shared library functions
const lib = await import('./lib.mjs');
const { log, cleanErrorMessage, formatAligned, formatToolExecutionFailure, extractToolErrorCore, getLogFile } = lib;

// Import feedback detection functions
import * as feedbackLib from './solve.feedback.lib.mjs';
// Import Sentry integration
const sentryLib = await import('./sentry.lib.mjs');
const { reportError } = sentryLib;

// Import GitHub functions for log attachment
import * as githubLib from './github.lib.mjs';
const { sanitizeLogContent, attachLogToGitHub } = githubLib;

const { detectAndCountFeedback } = feedbackLib;

// Import shared utilities from the restart-shared module
import * as restartShared from './solve.restart-shared.lib.mjs';
const { checkPRMerged, checkForUncommittedChanges, getUncommittedChangesDetails, executeToolIteration, buildUncommittedChangesFeedback, isApiError } = restartShared;

// Issue #1931: deleted/inaccessible repositories, PRs, issues, and branches
// are terminal states for watch mode, not retryable feedback checks.
const terminalStateLib = await import('./github-terminal-state.lib.mjs');
const { checkGitHubTerminalState } = terminalStateLib;

// Issue #2144: these probes answer with a ~33 KB pull request object and a full
// issue object on every iteration. Issue #2130 made the helper's own default
// runner quiet, but passing `$` here bypassed it and the payloads were still
// mirrored into the attached log. Bind the quiet options to the injected `$`.
const { quietProbe } = await import('./quiet-probe.lib.mjs');

// Issue #2144: watch mode must never exit silently — every stop is published as
// a GitHub comment naming the exact reason. A closed linked issue is not a stop
// condition here at all.
const stopReportingLib = await import('./automation-stop-reporting.lib.mjs');
const { reportAutomationStop } = stopReportingLib;
// Issue #2301: a failed AI session in this loop fails the run (see automation-failure.lib.mjs).
const { recordLoopToolFailure } = await import('./automation-failure.lib.mjs');

// Issue #1574: Interruptible sleep so CTRL+C is never blocked by a lingering timer
const { interruptibleSleep, parkIfShuttingDown } = await import('./interruptible-sleep.lib.mjs');
import { resumeAfterToolKill } from './solve.tool-kill-resume.lib.mjs'; // Issue #2408
// Issue #2119: one auto-restart budget shared with solve.auto-merge.lib.mjs, so
// a limit of 5 means 5 AI sessions in total rather than 5 per subsystem, and
// every label renders in the same `N/M` form.
const autoRestartBudget = await import('./auto-restart-budget.lib.mjs');
const { beginAutoRestartBudget, consumeAutoRestartIteration, formatAutoRestartLabel, formatAutoRestartLimit, getAutoRestartIterationsUsed, hasExhaustedAutoRestartBudget } = autoRestartBudget;
import { buildUncommittedChangesRestartComment, failOnAutoRestartBudgetExhausted } from './auto-restart-exhaustion.lib.mjs';
// Issue #2247 (H3): the Scala reproduction run restarted five times, each
// session byte-identical to the last, and committed nothing in any of them.
import { stopWhenSessionRepeated } from './session-progress.lib.mjs';

// Issue #1625: Central marker constants + tracked comment posting
const toolComments = await import('./tool-comments.lib.mjs');
const { postTrackedComment } = toolComments;

// Issue #1827: After each AI session, register the authenticated account's own
// comments (free-form status updates the agent posts itself) so the next
// detectAndCountFeedback() call doesn't mistake them for new human feedback.
const autoMergeHelpers = await import('./solve.auto-merge-helpers.lib.mjs');
const { trackAuthenticatedUserCommentsSince } = autoMergeHelpers;

// Issue #1728: Per-iteration working session summary attachment helper
// Issue #1763: Per-iteration PR ↔ issue link verification (in case the AI
// agent overwrites the PR body without a closing keyword and the iteration
// ends up being the last one).
import * as resultsLib from './solve.results.lib.mjs';
const { maybeAttachWorkingSessionSummary, ensurePullRequestIssueLink } = resultsLib;

// Issue #1056: Auto-resume on uncommitted changes — decide whether to call the
// agent again with --resume <sessionId> instead of restarting from scratch.
const autoResumeLib = await import('./auto-resume-uncommitted.lib.mjs');
const { decideAutoResumeOnUncommittedChanges, isAutoResumeOnUncommittedChangesEnabled } = autoResumeLib;

/**
 * Monitor for feedback in a loop and trigger restart when detected
 */
export const watchForFeedback = async params => {
  const { issueUrl, owner, repo, issueNumber, prNumber, prBranch, branchName, tempDir, argv } = params;

  const watchInterval = argv.watchInterval || 60; // seconds
  const isTemporaryWatch = argv.temporaryWatch || false;
  // Issue #2119: claim the shared budget; the same limit is honoured by the
  // auto-merge restart loop that solve.mjs runs afterwards.
  const maxAutoRestartIterations = beginAutoRestartBudget({ maxIterations: argv.autoRestartMaxIterations });

  // Track latest session data across all iterations for accurate pricing
  // Issue #1056: Seed from the *initial* tool execution so the first auto-restart
  // iteration can attempt --resume on the original session if the user opted in
  // via --auto-resume-on-uncommitted-changes.
  let latestSessionId = params.initialSessionId || null;
  let latestAnthropicCost = null;
  let latestResultModelUsage = params.initialResultModelUsage || null;

  // Issue #1290: Track whether auto-restart iterations actually ran and whether logs were uploaded
  // This helps solve.mjs decide whether to upload final logs
  let autoRestartIterationsRan = false;
  let lastIterationLogUploaded = false;

  // Track consecutive API errors for retry limit
  const MAX_API_ERROR_RETRIES = 3;
  let consecutiveApiErrors = 0;
  let toolKillResumeCount = 0; // Issue #2408: in-process resumes after a SIGKILL (OOM)
  let currentBackoffSeconds = watchInterval;

  await log('');
  if (isTemporaryWatch) {
    await log(formatAligned('🔄', 'AUTO-RESTART MODE ACTIVE', ''));
    await log(formatAligned('', 'Purpose:', 'Complete unfinished work from previous run', 2));
    await log(formatAligned('', 'Monitoring PR:', `#${prNumber}`, 2));
    await log(formatAligned('', 'Mode:', 'Auto-restart (NOT --watch mode)', 2));
    await log(formatAligned('', 'Stop conditions:', 'All changes committed OR PR merged OR max iterations reached', 2));
    await log(formatAligned('', 'Max iterations:', formatAutoRestartLimit(), 2));
    await log(formatAligned('', 'Note:', 'No wait time between iterations in auto-restart mode', 2));
  } else {
    await log(formatAligned('👁️', 'WATCH MODE ACTIVATED', ''));
    await log(formatAligned('', 'Checking interval:', `${watchInterval} seconds`, 2));
    await log(formatAligned('', 'Monitoring PR:', `#${prNumber}`, 2));
    await log(formatAligned('', 'Stop condition:', 'PR merged by maintainer', 2));
  }
  await log('');
  await log('Press Ctrl+C to stop watching manually');
  await log('');

  let iteration = 0;
  // Issue #2119: mirrors the shared budget counter so every label in this loop
  // reports the run-wide iteration number, not a per-subsystem one.
  let autoRestartCount = getAutoRestartIterationsUsed();
  let firstIterationInTemporaryMode = isTemporaryWatch;
  // Issue #2119: set when the budget runs out, so the caller learns the run failed.
  let budgetExhaustion = null;
  // Issue #2247 (H3): set when the loop stopped because two sessions were identical.
  let noProgressStop = null;

  while (true) {
    // Issue #4048: stand down while the interrupt handler commits and uploads the log.
    await parkIfShuttingDown(log, reason => formatAligned('🛑', 'Monitoring stopped:', `${reason} received — waiting for the interrupt handler to finish`, 2));
    iteration++;
    const currentTime = new Date();

    const terminalState = await checkGitHubTerminalState({
      owner,
      repo,
      issueNumber,
      prNumber,
      sourceBranchName: prBranch || branchName,
      commandRunner: quietProbe($),
    });
    if (terminalState.terminal && !terminalState.success) {
      await log('');
      await log(formatAligned('❌', 'GITHUB TARGET UNAVAILABLE:', terminalState.message, 2), { level: 'error' });
      for (const detail of terminalState.details || []) {
        await log(formatAligned('', 'Detail:', detail, 4), { level: 'error' });
      }
      await log(formatAligned('', 'Action:', 'Stopping watch mode', 2), { level: 'error' });
      await log('');
      // Issue #2144: report the stop on GitHub instead of exiting silently.
      await reportAutomationStop({ $, owner, repo, targetNumber: prNumber, reason: terminalState.reason, mode: 'watch', message: terminalState.message, details: terminalState.details, verbose: argv.verbose, log });
      break;
    }

    // Issue #2144: issue-scoped problems (closed / deleted linked issue) are not
    // watch-mode stop conditions; the loop keeps working on the pull request.
    if ((terminalState.mergeBlockers || []).length > 0 && iteration === 1) {
      for (const blocker of terminalState.mergeBlockers) {
        await log(formatAligned('⚠️', 'Linked issue:', `${blocker.message} Watch mode continues.`, 2), { level: 'warning' });
      }
    }

    // Check if PR is merged
    const isMerged = terminalState.terminal && terminalState.success ? true : await checkPRMerged(owner, repo, prNumber);
    if (isMerged) {
      await log('');
      await log(formatAligned('🎉', 'PR MERGED!', 'Stopping watch mode'));
      await log(formatAligned('', 'Pull request:', `#${prNumber} has been merged`, 2));

      // Issue #401: If --auto-delete-branch-on-merge is enabled in --watch mode,
      // delete the branch from the remote after the PR is merged. This enables
      // full GitHub Flow automation. Only applies in --watch mode (not auto-restart),
      // because auto-restart is for completing local work, not finalizing GitHub Flow.
      const shouldAutoDeleteBranch = !isTemporaryWatch && argv.autoDeleteBranchOnMerge && branchName;
      if (shouldAutoDeleteBranch) {
        await log('');
        await log(formatAligned('🗑️', 'AUTO-DELETE:', `Deleting branch ${branchName} after merge`));
        try {
          // Delete the branch from the remote via GitHub REST API.
          // We use `gh api ... -X DELETE` rather than `git push --delete` so we don't
          // require a configured local remote in tempDir at this point in the run.
          const deleteBranchResult = await $`gh api repos/${owner}/${repo}/git/refs/heads/${branchName} -X DELETE`;
          if (deleteBranchResult.code === 0) {
            await log(formatAligned('✅', 'Branch deleted:', `${branchName}`, 2));
          } else {
            const stderrText = deleteBranchResult.stderr?.toString().trim() || 'Unknown error';
            // 422 Reference does not exist -> branch was already deleted (e.g. GitHub's "Automatically delete head branches"
            // setting raced ahead of us). Treat as success rather than warning.
            if (/Reference does not exist|Not Found|422|404/i.test(stderrText)) {
              await log(formatAligned('✅', 'Branch already removed:', `${branchName} (no action needed)`, 2));
            } else {
              await log(formatAligned('⚠️', 'Branch deletion failed:', stderrText, 2));
              reportError(new Error(`Branch deletion returned non-zero exit code: ${stderrText}`), {
                context: 'delete_branch_on_merge_non_zero',
                owner,
                repo,
                branchName,
                exitCode: deleteBranchResult.code,
                operation: 'delete_remote_branch',
              });
            }
          }
        } catch (deleteError) {
          reportError(deleteError, {
            context: 'delete_branch_on_merge',
            owner,
            repo,
            branchName,
            operation: 'delete_remote_branch',
          });
          await log(formatAligned('⚠️', 'Branch deletion error:', cleanErrorMessage(deleteError), 2));
        }
      }

      await log('');
      break;
    }

    // In temporary watch mode, check if all changes have been committed
    if (isTemporaryWatch && !firstIterationInTemporaryMode) {
      const hasUncommitted = await checkForUncommittedChanges(tempDir, argv);
      if (!hasUncommitted) {
        await log('');
        await log(formatAligned('✅', 'CHANGES COMMITTED!', 'Exiting auto-restart mode'));
        await log(formatAligned('', 'All uncommitted changes have been resolved', '', 2));
        await log('');
        break;
      }

      // Issue #2119: the shared budget is exhausted. Previously this logged a
      // warning and broke out of the loop, leaving the very uncommitted changes
      // that triggered every restart on a temporary clone that is then deleted.
      // Now the run fails and the work is auto-committed first, so the result
      // stays visible in the PR.
      if (hasExhaustedAutoRestartBudget()) {
        const changes = await getUncommittedChangesDetails(tempDir);
        budgetExhaustion = await failOnAutoRestartBudgetExhausted({
          owner,
          repo,
          prNumber,
          tempDir,
          branchName: prBranch || branchName,
          $,
          log,
          formatAligned,
          blocker: changes.length > 0 ? `uncommitted changes remained: ${changes.join(', ')}` : 'uncommitted changes remained',
          subsystem: 'auto-restart on uncommitted changes',
        });
        break;
      }
    }

    // Check for feedback or handle initial uncommitted changes
    if (firstIterationInTemporaryMode) {
      await log(formatAligned('🔄', 'Initial restart:', 'Handling uncommitted changes...'));
    } else {
      await log(formatAligned('🔍', `Check #${iteration}:`, currentTime.toLocaleTimeString()));
    }

    try {
      // Get PR merge state status
      const prStateResult = await quietProbe($)`gh api repos/${owner}/${repo}/pulls/${prNumber} --jq '.mergeStateStatus'`;
      const mergeStateStatus = prStateResult.code === 0 ? prStateResult.stdout.toString().trim() : null;

      // Detect feedback using existing function
      let {
        feedbackLines,
        newPrComments = 0,
        newPrReviewComments = 0,
        newIssueComments = 0,
      } = await detectAndCountFeedback({
        prNumber,
        branchName: prBranch || branchName,
        owner,
        repo,
        issueNumber,
        isContinueMode: true,
        argv: { ...argv, verbose: false }, // Reduce verbosity in watch mode
        mergeStateStatus,
        workStartTime: null, // In watch mode, we want to count all comments as potential feedback
        log,
        formatAligned,
        cleanErrorMessage,
        $,
        repositoryPath: tempDir,
      });

      // Check if there's any feedback or if it's the first iteration in temporary mode
      const hasFeedback = feedbackLines && feedbackLines.length > 0;

      // In temporary watch mode, also check for uncommitted changes as a restart trigger
      let hasUncommittedInTempMode = false;
      if (isTemporaryWatch && !firstIterationInTemporaryMode) {
        hasUncommittedInTempMode = await checkForUncommittedChanges(tempDir, argv);
      }

      const shouldRestart = hasFeedback || firstIterationInTemporaryMode || hasUncommittedInTempMode;

      if (shouldRestart) {
        // Handle uncommitted changes in temporary watch mode (first iteration or subsequent)
        if (firstIterationInTemporaryMode || hasUncommittedInTempMode) {
          await log(formatAligned('📝', 'UNCOMMITTED CHANGES:', '', 2));
          // Get uncommitted changes for display using shared utility
          const changes = await getUncommittedChangesDetails(tempDir);
          for (const line of changes) {
            await log(formatAligned('', `• ${line}`, '', 4));
          }
          await log('');

          // Issue #2247 (H3): the previous session ended exactly like the one
          // before it, so re-running it would leave these same changes
          // uncommitted a sixth time. Stop, preserve the work, and leave the
          // remaining budget unspent.
          // Issue #2839: the message is no longer compared, so a new human comment must exempt the check here too.
          const hasNewHumanComments = newPrComments + newPrReviewComments + newIssueComments > 0;
          noProgressStop = hasNewHumanComments ? null : await stopWhenSessionRepeated({ owner, repo, prNumber, tempDir, branchName: prBranch || branchName, $, log, formatAligned, mode: 'watch', verbose: argv.verbose });
          if (noProgressStop) break;

          // Issue #2119: claim one iteration from the run-wide budget shared with
          // the auto-merge restart loop.
          autoRestartCount = consumeAutoRestartIteration();
          autoRestartIterationsRan = true; // Issue #1290: Mark that auto-restart iterations ran
          lastIterationLogUploaded = false; // Reset log upload tracking for new iteration
          const restartLabel = `Restart ${formatAutoRestartLabel(autoRestartCount)}`;
          await log(formatAligned('🔄', `${restartLabel}:`, `Running ${argv.tool.toUpperCase()} to handle uncommitted changes...`));

          // Post a comment to PR about auto-restart
          if (prNumber) {
            try {
              // Get uncommitted files list for the comment
              let uncommittedFilesList = '';
              if (changes.length > 0) {
                uncommittedFilesList = '\n\n**Uncommitted files:**\n```\n' + changes.join('\n') + '\n```';
              }

              // Issue #2492: the `N/M` heading already states the limit.
              const commentBody = buildUncommittedChangesRestartComment({ label: formatAutoRestartLabel(autoRestartCount), uncommittedFilesList });
              // Issue #1625: Track so this doesn't falsely count as AI-authored.
              await postTrackedComment({ $, owner, repo, targetNumber: prNumber, body: commentBody });
              await log(formatAligned('', '💬 Posted auto-restart notification to PR', '', 2));
            } catch (commentError) {
              reportError(commentError, {
                context: 'post_auto_restart_comment',
                owner,
                repo,
                prNumber,
                operation: 'comment_on_pr',
              });
              // Don't fail if comment posting fails
              await log(formatAligned('', '⚠️  Could not post comment to PR', '', 2));
            }
          }

          // Add uncommitted changes info to feedbackLines using shared utility
          if (!feedbackLines) {
            feedbackLines = [];
          }
          const uncommittedFeedback = buildUncommittedChangesFeedback(changes, autoRestartCount, maxAutoRestartIterations);
          feedbackLines.push(...uncommittedFeedback);
        } else {
          await log(formatAligned('📢', 'FEEDBACK DETECTED!', '', 2));
          feedbackLines.forEach(async line => {
            await log(formatAligned('', `• ${line}`, '', 4));
          });
          await log('');
          await log(formatAligned('🔄', 'Restarting:', `Re-running ${argv.tool.toUpperCase()} to handle feedback...`));
        }

        // Issue #1728: Scope the AI-comment check that gates --auto-attach-solution-summary
        // to comments posted during *this* iteration only, not across the whole watch loop.
        const iterationStartTime = new Date();

        let restartFeedbackLines = feedbackLines;
        let restartArgv = argv;
        const isUncommittedChangesRestart = isTemporaryWatch && (firstIterationInTemporaryMode || hasUncommittedInTempMode);
        const isClaudeTool = argv.tool === 'claude' || !argv.tool;
        const autoResumeOnUncommittedChanges = isUncommittedChangesRestart && isClaudeTool && isAutoResumeOnUncommittedChangesEnabled(argv);
        let autoResumeDecision = null;

        if (autoResumeOnUncommittedChanges) {
          let tokenUsage = null;
          if (latestSessionId && tempDir) {
            try {
              const { calculateSessionTokens } = await import('./claude.lib.mjs');
              tokenUsage = await calculateSessionTokens(latestSessionId, tempDir, latestResultModelUsage);
            } catch (tokenError) {
              await log(`   ⚠️  Could not calculate token usage for auto-resume decision: ${tokenError.message}`, { verbose: true });
            }
          }
          autoResumeDecision = decideAutoResumeOnUncommittedChanges({ argv, sessionId: latestSessionId, tokenUsage });
        }

        // Keep the older issue #661 experiment working independently. The issue
        // #1056 option takes precedence when enabled because it adds the required
        // context-headroom safety check.
        const legacyResumeRequested = isUncommittedChangesRestart && isClaudeTool && (argv.resumeOnAutoRestart || argv['resume-on-auto-restart']);
        const shouldUseSessionResume = autoResumeOnUncommittedChanges ? autoResumeDecision?.resume === true : Boolean(legacyResumeRequested && global.previousSessionId);
        const resumeSessionId = autoResumeOnUncommittedChanges ? latestSessionId : global.previousSessionId;

        if (shouldUseSessionResume) {
          await log(formatAligned('', 'Experimental session resume: using minimal auto-restart prompt', '', 2));
          await log(formatAligned('', `Resuming session: ${resumeSessionId}`, '', 2));

          if (autoResumeDecision?.reason === 'ok') {
            await log(formatAligned('', `Peak context usage: ${autoResumeDecision.peak.toLocaleString()} / ${autoResumeDecision.limit.toLocaleString()} usable tokens (${autoResumeDecision.usedPercent.toFixed(1)}%, threshold ${autoResumeDecision.threshold}%)`, '', 2));
          }

          if (!autoResumeOnUncommittedChanges && argv.verbose) {
            try {
              const { calculateSessionTokens } = await import('./claude.lib.mjs');
              const tokenUsage = await calculateSessionTokens(resumeSessionId, tempDir);
              if (tokenUsage?.totalTokens) {
                await log(formatAligned('', `Previous session tokens: ${tokenUsage.totalTokens.toLocaleString()}`, '', 2));
              }
            } catch {
              await log(formatAligned('', 'Could not read previous session token usage', '', 2));
            }
          }

          const { generateMinimalRestartPrompt } = await import('./solve.minimal-restart-prompt.lib.mjs');
          const minimalPrompt = await generateMinimalRestartPrompt(tempDir, $);
          restartFeedbackLines = [minimalPrompt];
          restartArgv = {
            ...argv,
            resume: resumeSessionId,
            minimalRestartContext: true,
          };

          await log(formatAligned('', `Minimal restart prompt size: ${minimalPrompt.length} characters`, '', 2));
        } else if (autoResumeOnUncommittedChanges) {
          const skipReason = autoResumeDecision?.reason === 'context_too_full' ? `peak context usage ${autoResumeDecision.usedPercent.toFixed(1)}% reached the ${autoResumeDecision.threshold}% threshold` : autoResumeDecision?.reason === 'no_session_id' ? 'no previous session ID is available' : 'context usage could not be verified';
          await log(formatAligned('', 'Auto-resume skipped:', `${skipReason}; starting a fresh session`, 2));
        }

        // Execute tool using shared utility
        const runIteration = ({ argv: iterationArgv, feedbackLines }) => executeToolIteration({ issueUrl, owner, repo, issueNumber, prNumber, branchName: prBranch || branchName, tempDir, mergeStateStatus, feedbackLines, argv: iterationArgv });
        let toolResult = await runIteration({ argv: restartArgv, feedbackLines: restartFeedbackLines });
        // Issue #2408: a tool killed by SIGKILL (exit 137, OOM) resumes its own session in-process.
        // Issue #2498: once the pull request is merged nothing is recovered; the next pass sees the merge and finishes.
        let toolKillWorkDone = false;
        if (!toolResult.success) ({ toolResult, attemptsUsed: toolKillResumeCount, workDone: toolKillWorkDone } = await resumeAfterToolKill({ toolResult, attemptsUsed: toolKillResumeCount, argv, runIteration, $, owner, repo, prNumber, log, isWorkDone: () => checkPRMerged(owner, repo, prNumber) }));
        if (toolKillWorkDone) continue;

        if (toolResult.sessionId && (argv.resumeOnAutoRestart || argv['resume-on-auto-restart'])) {
          global.previousSessionId = toolResult.sessionId;
        }

        // Issue #1827: Track the authenticated account's own comments posted
        // during this session window so they are filtered (by ID) on the next
        // feedback check instead of re-triggering a restart.
        try {
          const tracked = await trackAuthenticatedUserCommentsSince(owner, repo, prNumber, issueNumber, iterationStartTime, quietProbe($), { verbose: argv.verbose });
          if (argv.verbose && tracked.length > 0) {
            await log(formatAligned('🧷', 'Tracked own session comments:', `${tracked.length} (won't count as feedback)`, 2));
          }
        } catch (trackError) {
          reportError(trackError, {
            context: 'track_authenticated_user_session_comments',
            prNumber,
            owner,
            repo,
            operation: 'track_session_comments',
          });
        }

        if (!toolResult.success) {
          // Issue #1290: Upload failure logs for auto-restart iterations when --attach-logs is enabled
          // This ensures that failed auto-restart sessions still report their logs
          // Issue #2301: returns whether the log was attached (null: not attempted), so a stop
          // comment posted after it never points to a log that is not there.
          const attachFailureLog = async () => {
            if (!(isTemporaryWatch && prNumber && (argv.attachLogs || argv['attach-logs']))) return null;
            let attached = false;
            await log('');
            await log(formatAligned('📎', 'Uploading auto-restart failure log...', ''));
            try {
              const logFile = getLogFile();
              if (logFile) {
                // Use "Auto-restart X/Y Failure Log" format to distinguish from success logs
                const iterationLabel = formatAutoRestartLabel(autoRestartCount);
                const customTitle = `⚠️ Auto-restart ${iterationLabel} Failure Log`;
                const logUploadSuccess = await attachLogToGitHub({
                  logFile,
                  targetType: 'pr',
                  targetNumber: prNumber,
                  owner,
                  repo,
                  $,
                  log,
                  sanitizeLogContent,
                  verbose: argv.verbose,
                  customTitle,
                  sessionId: toolResult.sessionId || latestSessionId,
                  tempDir,
                  // Include error information in the log upload
                  errorMessage: formatToolExecutionFailure({ tool: argv.tool, toolResult }),
                  // Include pricing data if available from failed attempt
                  publicPricingEstimate: toolResult.publicPricingEstimate,
                  pricingInfo: toolResult.pricingInfo,
                  // Mark if this was a usage limit failure
                  isUsageLimit: toolResult.limitReached,
                  limitResetTime: toolResult.limitResetTime,
                  // Issue #1225: Pass model and tool info for PR comments
                  requestedModel: argv.originalModel || argv.model,
                  tool: argv.tool || 'claude',
                  // Issue #1508: Pass model usage for failure log (cost info per model)
                  resultModelUsage: toolResult.resultModelUsage || null,
                });

                if (logUploadSuccess) {
                  await log(formatAligned('', '✅ Auto-restart failure log uploaded to PR', '', 2));
                  lastIterationLogUploaded = true; // Issue #1290: Mark that logs were uploaded
                  attached = true;
                } else {
                  await log(formatAligned('', '⚠️  Could not upload auto-restart failure log', '', 2));
                }
              }
            } catch (logUploadError) {
              reportError(logUploadError, {
                context: 'attach_auto_restart_failure_log',
                prNumber,
                owner,
                repo,
                autoRestartCount,
                operation: 'upload_failure_log',
              });
              await log(formatAligned('', `⚠️  Log upload error: ${cleanErrorMessage(logUploadError)}`, '', 2));
            }
            return attached;
          };

          // Check if this is an API error using shared utility
          if (isApiError(toolResult)) {
            consecutiveApiErrors++;
            await log(formatAligned('⚠️', `${argv.tool.toUpperCase()} execution failed`, `API error detected (${consecutiveApiErrors}/${MAX_API_ERROR_RETRIES})`, 2));

            if (consecutiveApiErrors >= MAX_API_ERROR_RETRIES) {
              await log('');
              await log(formatAligned('❌', 'MAXIMUM API ERROR RETRIES REACHED', ''));
              // Issue #1845: surface the core error (e.g. "API Error: Output blocked by content
              // filtering policy"); toolResult.result is often unset on failure, so prefer errorInfo.
              await log(formatAligned('', 'Error details:', extractToolErrorCore({ toolResult }) || 'Unknown API error', 2));
              await log(formatAligned('', 'Consecutive failures:', `${consecutiveApiErrors}`, 2));
              await log(formatAligned('', 'Action:', 'Exiting watch mode to prevent infinite loop', 2));
              await log('');
              await log('Please check:');
              await log('  1. The model name is valid for the selected tool');
              await log('  2. You have proper authentication configured');
              await log('  3. The API endpoint is accessible');
              await log('');
              // Issue #2301: attach this session's failure log before saying why the loop stopped.
              const logAttached = await attachFailureLog();
              // Issue #2144: say on GitHub why the loop stopped.
              await reportAutomationStop({
                $,
                owner,
                repo,
                targetNumber: prNumber,
                reason: 'tool_failure',
                mode: 'watch',
                message: `${argv.tool.toUpperCase()} failed ${consecutiveApiErrors} times in a row: ${extractToolErrorCore({ toolResult }) || 'unknown API error'}`,
                verbose: argv.verbose,
                log,
                logAttached,
              });
              recordLoopToolFailure({ reason: 'tool_failure', mode: 'watch', message: extractToolErrorCore({ toolResult }) || 'unknown API error' });
              break; // Exit the watch loop
            }

            // Apply exponential backoff for API errors
            currentBackoffSeconds = Math.min(currentBackoffSeconds * 2, 300); // Cap at 5 minutes
            await log(formatAligned('', 'Backing off:', `Will retry after ${currentBackoffSeconds} seconds`, 2));
          } else {
            // Non-API error, reset consecutive counter
            consecutiveApiErrors = 0;
            currentBackoffSeconds = watchInterval;
            await log(formatAligned('⚠️', `${argv.tool.toUpperCase()} execution failed`, 'Will retry in next check', 2));
          }

          await attachFailureLog();
        } else {
          // Success - reset error counters
          consecutiveApiErrors = 0;
          currentBackoffSeconds = watchInterval;

          // Capture latest session data from successful execution for accurate pricing
          if (toolResult.sessionId) {
            latestSessionId = toolResult.sessionId;
            latestAnthropicCost = toolResult.anthropicTotalCostUSD;
            if (argv.verbose) {
              await log(`   📊 Session data captured: ${latestSessionId}`, { verbose: true });
              if (latestAnthropicCost !== null && latestAnthropicCost !== undefined) {
                await log(`   💰 Anthropic cost: $${latestAnthropicCost.toFixed(6)}`, { verbose: true });
              }
            }
          }

          // Issue #1056: Track latest model usage so the next auto-resume decision
          // can re-evaluate context-window usage against the most recent peak.
          if (toolResult.resultModelUsage) {
            latestResultModelUsage = toolResult.resultModelUsage;
          }

          // Issue #1508: Compute budget stats for auto-restart log comment.
          // Issue #2132: shared with the top-level run and the
          // auto-restart-until-mergeable loop via buildSessionBudgetStatsData,
          // so every working session derives its own stats the same way (and
          // skips them entirely when `--attach-logs` is disabled).
          const { buildSessionBudgetStatsData } = await import('./solve.results.lib.mjs');
          const autoRestartBudgetStatsData = await buildSessionBudgetStatsData({
            argv,
            sessionId: latestSessionId,
            tempDir,
            resultModelUsage: toolResult.resultModelUsage,
            streamTokenUsage: toolResult.streamTokenUsage || null,
            subAgentCalls: toolResult.subAgentCalls || null,
            pricingInfo: toolResult.pricingInfo || null,
          });

          // Issue #1761: Post the working session **summary** BEFORE uploading
          // the working session **log** so the summary always appears above
          // the log in PR comment chronological order. The summary acts as a
          // human-readable header for the (potentially very long) log that
          // follows, and reordering matches the top-level flow in
          // src/solve.mjs (which calls maybeAttachWorkingSessionSummary
          // before verifyResults / attachLogToGitHub).
          //
          // Issue #1728: Attach a "Working session summary" comment for this
          // iteration if the AI didn't post any comments of its own (and
          // --auto-attach-solution-summary is enabled, which it is by default).
          // Same fix as in solve.auto-merge.lib.mjs — every working session,
          // not just the top-level run, should honour the auto-attach flag.
          try {
            await maybeAttachWorkingSessionSummary({
              argv,
              resultSummary: toolResult.resultSummary,
              workStartTime: iterationStartTime,
              owner,
              repo,
              prNumber,
              issueNumber,
              success: true,
              pricingInfo: toolResult.pricingInfo,
              budgetStatsData: autoRestartBudgetStatsData,
            });
          } catch (summaryError) {
            reportError(summaryError, {
              context: 'attach_watch_working_session_summary',
              prNumber,
              owner,
              repo,
              autoRestartCount,
              operation: 'attach_working_session_summary',
            });
            await log(formatAligned('', `⚠️  Working session summary error: ${cleanErrorMessage(summaryError)}`, '', 2));
          }

          // Issue #1107: Attach log after each auto-restart session with its own cost estimation
          // This ensures each restart has its own log comment instead of one combined log at the end
          const shouldAttachLogs = argv.attachLogs || argv['attach-logs'];
          if (isTemporaryWatch && prNumber && shouldAttachLogs) {
            await log('');
            await log(formatAligned('📎', 'Uploading auto-restart session log...', ''));
            try {
              const logFile = getLogFile();
              if (logFile) {
                // Use "Auto-restart X/Y Log" format as requested in issue #1107
                const iterationLabel = formatAutoRestartLabel(autoRestartCount);
                const customTitle = `🔄 Auto-restart ${iterationLabel} Log`;
                const logUploadSuccess = await attachLogToGitHub({
                  logFile,
                  targetType: 'pr',
                  targetNumber: prNumber,
                  owner,
                  repo,
                  $,
                  log,
                  sanitizeLogContent,
                  verbose: argv.verbose,
                  customTitle,
                  sessionId: latestSessionId,
                  tempDir,
                  anthropicTotalCostUSD: latestAnthropicCost,
                  // Pass agent tool pricing data when available
                  publicPricingEstimate: toolResult.publicPricingEstimate,
                  pricingInfo: toolResult.pricingInfo,
                  // Issue #1225: Pass model and tool info for PR comments
                  requestedModel: argv.originalModel || argv.model,
                  tool: argv.tool || 'claude',
                  // Issue #1508: Include budget stats (context/token/cost) for auto-restart log
                  resultModelUsage: toolResult.resultModelUsage || null,
                  budgetStatsData: autoRestartBudgetStatsData,
                });

                if (logUploadSuccess) {
                  await log(formatAligned('', '✅ Auto-restart session log uploaded to PR', '', 2));
                  lastIterationLogUploaded = true; // Issue #1290: Mark that logs were uploaded
                } else {
                  await log(formatAligned('', '⚠️  Could not upload auto-restart session log', '', 2));
                }
              }
            } catch (logUploadError) {
              reportError(logUploadError, {
                context: 'attach_auto_restart_log',
                prNumber,
                owner,
                repo,
                autoRestartCount,
                operation: 'upload_session_log',
              });
              await log(formatAligned('', `⚠️  Log upload error: ${cleanErrorMessage(logUploadError)}`, '', 2));
            }
          }

          // Issue #1763: Re-verify the PR body contains a closing keyword for
          // the issue after every iteration. The AI agent can rewrite the PR
          // description mid-session and any iteration may turn out to be the
          // last one (interrupt, hit iteration cap, billing limit, etc.), so
          // we cannot rely on a single end-of-run check.
          if (prNumber && issueNumber && owner && repo) {
            try {
              await log(formatAligned('🔗', 'Verifying PR issue link after iteration...', '', 2));
              await ensurePullRequestIssueLink({
                prNumber,
                issueNumber,
                owner,
                repo,
                argv,
              });
            } catch (issueLinkError) {
              reportError(issueLinkError, {
                context: 'ensure_pr_issue_link_watch_iteration',
                prNumber,
                owner,
                repo,
                autoRestartCount,
                operation: 'ensure_pr_issue_link',
              });
              await log(formatAligned('', `⚠️  PR issue link check error: ${cleanErrorMessage(issueLinkError)}`, '', 2));
            }
          }

          await log('');
          if (isTemporaryWatch) {
            await log(formatAligned('✅', `${argv.tool.toUpperCase()} execution completed:`, 'Checking for remaining changes...'));
          } else {
            await log(formatAligned('✅', `${argv.tool.toUpperCase()} execution completed:`, 'Resuming watch mode...'));
          }

          // Auto-commit any uncommitted changes after successful tool execution
          // This prevents infinite restart loops when tools make changes but don't commit them
          try {
            const gitStatusResult = await $({ cwd: tempDir })`git status --porcelain 2>&1`;
            if (gitStatusResult.code === 0) {
              const statusOutput = gitStatusResult.stdout.toString().trim();
              if (statusOutput) {
                await log(formatAligned('💾', 'Auto-committing changes:', 'Found uncommitted changes after tool execution'));
                const addResult = await $({ cwd: tempDir })`git add -A`;
                if (addResult.code === 0) {
                  const commitMessage = `Auto-commit: Changes made by ${argv.tool.toUpperCase()} during problem-solving session`;
                  const commitResult = await $({ cwd: tempDir })`git commit -m ${commitMessage}`;
                  if (commitResult.code === 0) {
                    await log(formatAligned('✅', 'Changes committed successfully', '', 2));
                  } else {
                    await log(formatAligned('⚠️', 'Failed to commit changes:', commitResult.stderr?.toString().trim(), 2));
                  }
                } else {
                  await log(formatAligned('⚠️', 'Failed to stage changes:', addResult.stderr?.toString().trim(), 2));
                }
              }
            }
          } catch (commitError) {
            reportError(commitError, {
              context: 'auto_commit_after_tool_execution',
              tempDir,
              tool: argv.tool,
              operation: 'auto_commit_changes'
            });
            await log(formatAligned('⚠️', 'Error during auto-commit:', commitError.message, 2));
          }
        }

        // Clear the first iteration flag after handling initial uncommitted changes
        if (firstIterationInTemporaryMode) {
          firstIterationInTemporaryMode = false;
        }
      } else {
        await log(formatAligned('', 'No feedback detected', 'Continuing to watch...', 2));
      }
    } catch (error) {
      reportError(error, {
        context: 'watch_pr_general',
        prNumber,
        owner,
        repo,
        operation: 'watch_pull_request',
      });
      await log(formatAligned('⚠️', 'Check failed:', cleanErrorMessage(error), 2));
      if (!isTemporaryWatch) {
        await log(formatAligned('', 'Will retry in:', `${watchInterval} seconds`, 2));
      }
    }

    // Wait for next interval (skip wait entirely in temporary watch mode / auto-restart)
    if (!isTemporaryWatch && !firstIterationInTemporaryMode) {
      // Use backoff interval if we have consecutive API errors
      const actualWaitSeconds = consecutiveApiErrors > 0 ? currentBackoffSeconds : watchInterval;
      const actualWaitMs = actualWaitSeconds * 1000;
      await log(formatAligned('⏱️', 'Next check in:', `${actualWaitSeconds} seconds...`, 2));
      await log(''); // Blank line for readability
      await interruptibleSleep(actualWaitMs);
    } else if (isTemporaryWatch && !firstIterationInTemporaryMode) {
      // In auto-restart mode, check immediately without waiting
      await log(formatAligned('', 'Checking immediately for uncommitted changes...', '', 2));
      await log(''); // Blank line for readability
    }
  }

  // Return latest session data for accurate pricing in log uploads
  // Issue #1290: Include flags to help solve.mjs decide whether to upload final logs
  return {
    latestSessionId,
    latestAnthropicCost,
    autoRestartIterationsRan, // True if any auto-restart iterations actually ran
    lastIterationLogUploaded, // True if the last iteration's logs were uploaded
    // Issue #2119: false when the shared auto-restart budget ran out, so the run
    // is reported as failed instead of silently exiting with work still pending.
    success: !budgetExhaustion && !noProgressStop,
    // Issue #2247 (H3): stopping for lack of progress is a failure too - the
    // task is unfinished, the run just refused to pay for a sixth identical try.
    reason: budgetExhaustion?.reason || noProgressStop?.reason || null,
    autoRestartLimitReached: Boolean(budgetExhaustion),
  };
};

/**
 * Start watch mode after initial execution
 */
export const startWatchMode = async params => {
  const { argv } = params;

  if (argv.verbose) {
    await log('');
    await log('📊 startWatchMode called with:', { verbose: true });
    await log(`   argv.watch: ${argv.watch}`, { verbose: true });
    await log(`   params.prNumber: ${params.prNumber || 'null'}`, { verbose: true });
  }

  if (!argv.watch) {
    if (argv.verbose) {
      await log('   Watch mode not enabled - exiting startWatchMode', { verbose: true });
    }
    return null; // Watch mode not enabled
  }

  if (!params.prNumber) {
    await log('');
    await log(formatAligned('⚠️', 'Watch mode:', 'Requires a pull request'));
    await log(formatAligned('', 'Note:', 'Watch mode only works with existing PRs', 2));
    if (argv.verbose) {
      await log('   prNumber is missing - cannot start watch mode', { verbose: true });
    }
    return null;
  }

  // Start the watch loop and return session data
  return await watchForFeedback(params);
};
