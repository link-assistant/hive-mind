/**
 * Error handling utilities for solve.mjs
 */

// Import exit handler
import { RepositorySetupError } from '../../runtime/errors/repository-setup-failure.mjs';
import { safeExit } from '../../runtime/exit-handler.mjs';

import { wrapDollarWithGhRetry as _wrapDollarWithGhRetry } from '../rate-limit.mjs'; // rate-limit marker (#1726): gh API calls flow through $ wrapped by caller
// Import Sentry integration
import { reportError } from '../../telemetry/sentry.mjs';

// Import GitHub error reporter
import { handleErrorWithIssueCreation } from '../error-reporter.mjs';
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';
import { EXIT_CODE_ROUTER_AUTH_VIOLATION, formatRouterAuthViolation } from '../../router/auth-guard.mjs';
import { emptyRepositoryFailure } from '../../cli/tasks/failure-signature.mjs';
import { isPrepareOnly } from '../../formal-ai/index.mjs';

export const isErrorIssueAutoCreationDisabled = argv => !!(argv?.disableReportIssue || argv?.disableIssueAutoCreationOnError);

/** Security admission failures must bypass ordinary retry, reporting and recovery. */
export const exitOnRouterAuthViolation = async (error, { log, safeExit: exit = safeExit }) => {
  if (!error?.routerAuthViolation) return false;
  await log(`❌ ${formatRouterAuthViolation(error.routerAuthViolation)}`, { level: 'error' });
  await exit(EXIT_CODE_ROUTER_AUTH_VIOLATION, 'Router authentication admission refused', { skipPreExit: true });
  return true;
};

/**
 * Handles log attachment and PR closing on failure
 */
export const handleFailure = async options => {
  const { error, errorType, shouldAttachLogs, argv, global, owner, repo, log, getLogFile, attachLogToGitHub, cleanErrorMessage, sanitizeLogContent, cleanupContext, $ } = options;
  if (isPrepareOnly(argv)) return;
  const disableIssueCreation = isErrorIssueAutoCreationDisabled(argv);

  // Issue #2263: exceptions and unhandled rejections are terminal solution
  // failures too. A prior ready conversion must not survive them.
  const failurePrNumber = global.createdPR?.number;
  if (failurePrNumber && typeof $ === 'function') {
    try {
      const { ensurePullRequestStaysDraftAfterFailure } = await import('../pulls/pr-draft-state.mjs');
      await ensurePullRequestStaysDraftAfterFailure({ owner: global.owner || owner, repo: global.repo || repo, prNumber: failurePrNumber, $, log, reason: `${errorType || 'execution'} error` });
    } catch (draftError) {
      await log(`  ⚠️  Could not restore draft state after failure: ${draftError.message}`, { verbose: true });
    }
  }

  // Issue #1845 / #1834: "On all failures we automatically commit uncommitted changes by default."
  // Exceptions, unhandled rejections and main-execution errors exit here WITHOUT passing through the
  // tool-failure auto-commit chokepoint in solve.mjs, so preserve (commit + push) any work the agent
  // left on disk first. Gated by config (default on; HIVE_MIND_AUTO_COMMIT_ON_CRITICAL_ERROR=false).
  // Best-effort: never let a commit failure mask the original error.
  try {
    const { criticalErrorRecovery } = await import('../../config/config.mjs');
    if (criticalErrorRecovery.autoCommitUncommittedChanges && cleanupContext?.tempDir) {
      const { commitUncommittedChangesOnCriticalError, preservationNote } = await import('../../git/critical-error-commit.mjs');
      const preserved = await commitUncommittedChangesOnCriticalError({
        tempDir: cleanupContext.tempDir,
        branchName: cleanupContext.branchName,
        $,
        log,
        reason: `${errorType || 'execution'} error`,
      });
      global.failurePreservationNote = preservationNote(preserved);
    }
  } catch (preserveError) {
    await log(`  ⚠️  Could not auto-commit changes before failure exit: ${preserveError.message}`, { verbose: true });
  }

  // Offer to create GitHub issue for the error
  try {
    await handleErrorWithIssueCreation({
      error,
      errorType,
      logFile: getLogFile(),
      context: {
        owner: global.owner || owner,
        repo: global.repo || repo,
        prNumber: global.createdPR?.number,
        errorType,
      },
      skipPrompt: !process.stdin.isTTY || argv.noIssueCreation || disableIssueCreation,
      autoReport: argv.autoReportIssue,
      disableReport: disableIssueCreation,
    });
  } catch (issueError) {
    reportError(issueError, {
      context: 'automatic_issue_creation',
      operation: 'handle_error_with_issue_creation',
    });
    await log(`⚠️  Could not create issue: ${issueError.message}`, { level: 'warning' });
  }

  // If --attach-logs is enabled, try to attach failure logs
  if (shouldAttachLogs && getLogFile()) {
    // Issues #1212, #1462: Upload logs to PR if available, otherwise fall back to the issue
    const hasPR = global.createdPR && global.createdPR.number;
    const hasIssue = global.issueNumber;
    const targetType = hasPR ? 'pr' : hasIssue ? 'issue' : null;
    const targetNumber = hasPR ? global.createdPR.number : hasIssue ? global.issueNumber : null;
    const targetLabel = hasPR ? 'Pull Request' : `original issue #${targetNumber}`;

    if (targetType && targetNumber) {
      await log(`\n📄 Attempting to attach failure logs to ${targetLabel}...`);
      try {
        const logUploadSuccess = await attachLogToGitHub({
          logFile: getLogFile(),
          targetType,
          targetNumber,
          owner: global.owner || owner,
          repo: global.repo || repo,
          $,
          log,
          sanitizeLogContent,
          verbose: argv.verbose,
          errorMessage: [cleanErrorMessage(error), global.failurePreservationNote].filter(Boolean).join('\n\n'),
          failureActionSection: error?.failureActionSection || null,
          // Issue #1225: Pass model and tool info for PR comments
          argv,
          requestedModel: argv.originalModel || argv.model,
          tool: argv.tool || 'claude',
        });
        if (logUploadSuccess) {
          await log(`📎 Failure log posted to ${targetLabel}`);
          if (!hasPR && hasIssue) global.prePullRequestFailureNotificationPosted = true;
        }
      } catch (attachError) {
        reportError(attachError, {
          context: 'attach_failure_log',
          targetType,
          targetNumber,
          errorType,
          operation: `attach_log_to_${targetType}`,
        });
        await log(`⚠️  Could not post failure log to ${targetLabel}: ${attachError.message}`, { level: 'warning' });
      }
    }
  }

  // If --auto-close-pull-request-on-fail is enabled, close the PR.
  // Issue #2492: the close comment no longer says "Logs have been attached" -
  // that was posted even without --attach-logs or after a failed upload.
  if (argv.autoClosePullRequestOnFail && global.createdPR && global.createdPR.number) {
    await log('\n🔒 Auto-closing pull request due to failure...');
    try {
      const closeMessage = await sanitizeForPublication(errorType === 'uncaughtException' ? 'Auto-closed due to uncaught exception.' : errorType === 'unhandledRejection' ? 'Auto-closed due to unhandled rejection.' : 'Auto-closed due to execution failure.');

      const result = await $`gh pr close ${global.createdPR.number} --repo ${global.owner || owner}/${global.repo || repo} --comment ${closeMessage}`;
      if (result.exitCode === 0) {
        await log('✅ Pull request closed successfully');
      }
    } catch (closeError) {
      reportError(closeError, {
        context: 'close_pr_on_failure',
        prNumber: global.createdPR?.number,
        owner,
        repo,
        operation: 'close_pull_request',
      });
      await log(`⚠️  Could not close pull request: ${closeError.message}`, { level: 'warning' });
    }
  }
};

/**
 * Creates an uncaught exception handler
 */
export const createUncaughtExceptionHandler = options => {
  const { log, cleanErrorMessage, absoluteLogPath, shouldAttachLogs, argv, global, owner, repo, getLogFile, attachLogToGitHub, sanitizeLogContent, cleanupContext, $ } = options;

  return async error => {
    if (await exitOnRouterAuthViolation(error, options)) return;
    await log(`\n❌ Uncaught Exception: ${cleanErrorMessage(error)}`, { level: 'error' });
    await log(`   📁 Full log file: ${absoluteLogPath}`, { level: 'error' });

    await handleFailure({
      error,
      errorType: 'uncaughtException',
      shouldAttachLogs,
      argv,
      global,
      owner,
      repo,
      log,
      getLogFile,
      attachLogToGitHub,
      cleanErrorMessage,
      sanitizeLogContent,
      cleanupContext,
      $,
    });

    await safeExit(1, 'Error occurred');
  };
};

/**
 * Creates an unhandled rejection handler
 */
export const createUnhandledRejectionHandler = options => {
  const { log, cleanErrorMessage, absoluteLogPath, shouldAttachLogs, argv, global, owner, repo, getLogFile, attachLogToGitHub, sanitizeLogContent, cleanupContext, $ } = options;

  return async reason => {
    if (await exitOnRouterAuthViolation(reason, options)) return;
    await log(`\n❌ Unhandled Rejection: ${cleanErrorMessage(reason)}`, { level: 'error' });
    await log(`   📁 Full log file: ${absoluteLogPath}`, { level: 'error' });

    await handleFailure({
      error: reason,
      errorType: 'unhandledRejection',
      shouldAttachLogs,
      argv,
      global,
      owner,
      repo,
      log,
      getLogFile,
      attachLogToGitHub,
      cleanErrorMessage,
      sanitizeLogContent,
      cleanupContext,
      $,
    });

    await safeExit(1, 'Error occurred');
  };
};

/**
 * Handles the case where no PR is available when one is required
 */
export const handleNoPrAvailableError = async ({ isContinueMode, tempDir, issueNumber, issueUrl, owner, repo, log, formatAligned }) => {
  // Issue #1774: when an explicit target repo is known, surface --repo in the
  // recovery hint so users do not hit the same fork-base resolution trap.
  const repoFlag = owner && repo ? ` --repo ${owner}/${repo}` : '';
  await log('');
  await log(formatAligned('❌', 'FATAL ERROR:', 'No pull request available'), { level: 'error' });
  await log('');
  await log('  🔍 What happened:');
  if (isContinueMode) {
    await log('     Continue mode is active but no PR number is available.');
    await log('     This usually means PR creation failed or was skipped incorrectly.');
  } else {
    await log('     Auto-PR creation is enabled but no PR was created.');
    await log('     PR creation may have failed without throwing an error.');
  }
  await log('');
  await log('  💡 Why this is critical:');
  await log('     The solve command requires a PR for:');
  await log('     • Tracking work progress');
  await log('     • Receiving and processing feedback');
  await log('     • Managing code changes');
  await log('     • Auto-merging when complete');
  await log('');
  await log('  🔧 How to fix:');
  await log('');
  await log('  Option 1: Create PR manually and use --continue');
  await log(`     cd ${tempDir}`);
  await log(`     gh pr create --draft --title "Fix issue #${issueNumber}" --body "Fixes #${issueNumber}"${repoFlag}`);
  await log('     # Then use the PR URL with solve.mjs');
  await log('');
  await log('  Option 2: Start fresh without continue mode');
  await log(`     ../../../solve.mjs "${issueUrl}" --auto-pull-request-creation`);
  await log('');
  await log('  Option 3: Disable auto-PR creation (Claude will create it)');
  await log(`     ../../../solve.mjs "${issueUrl}" --no-auto-pull-request-creation`);
  await log('');
  await safeExit(1, 'No PR available');
};

/**
 * Handles execution errors in the main catch block
 */
export const handleMainExecutionError = async options => {
  const { error, log, cleanErrorMessage, absoluteLogPath, shouldAttachLogs, argv, global, owner, repo, getLogFile, attachLogToGitHub, sanitizeLogContent, cleanupContext, phase, $ } = options;
  if (await exitOnRouterAuthViolation(error, options)) return;

  // Special handling for authentication errors
  if (error.isAuthError) {
    await log('\n❌ AUTHENTICATION ERROR', { level: 'error' });
    await log('', { level: 'error' });
    await log('   The AI tool authentication has failed.', { level: 'error' });
    await log('   This error cannot be resolved by retrying.', { level: 'error' });
    await log('', { level: 'error' });
    await log(`   Error: ${cleanErrorMessage(error)}`, { level: 'error' });
    await log('', { level: 'error' });
    await log(`   📁 Full log file: ${absoluteLogPath}`, { level: 'error' });

    // Don't try to attach logs or create issues for auth errors
    await safeExit(1, 'Authentication error');
    return;
  }

  // Generic cleaning drops all but the first line. Setup errors already
  // contain bounded, sanitized diagnostics from both Git output streams.
  const setupFailure = error instanceof RepositorySetupError;
  const reason = setupFailure ? error.message : cleanErrorMessage(error);
  if (!error?.hiveMindUserFacingLogged) {
    await log(`Error executing command: ${reason}`, { level: 'error' });
  }
  if (phase) await log(`Solve failure phase: ${phase}`, { verbose: true });
  await log(`Stack trace: ${error.stack}`, { verbose: true });
  await log(`   📁 Full log file: ${absoluteLogPath}`, { level: 'error' });

  await handleFailure({
    error,
    errorType: 'execution',
    // safeExit sends the setup-specific instructions with either kind of notification.
    shouldAttachLogs: shouldAttachLogs && !setupFailure,
    argv,
    global,
    owner,
    repo,
    log,
    getLogFile,
    attachLogToGitHub,
    cleanErrorMessage,
    sanitizeLogContent,
    cleanupContext,
    $,
  });

  await safeExit(1, setupFailure || emptyRepositoryFailure.test(reason) ? reason : 'Error occurred');
};
