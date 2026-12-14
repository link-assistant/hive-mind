/**
 * Interrupt wrapper factory for signal handling in solve sessions.
 *
 * On SIGINT or SIGTERM, auto-commits uncommitted changes, restores the pull request draft state and
 * uploads session logs if --attach-logs is enabled.
 */

import { describeSolveProgressForDiagnostics, getLastSolveProgress } from './solve-progress.lib.mjs';
import { prepareInterruptedLogUpload } from './log-upload-snapshot.lib.mjs';

/**
 * Creates an interrupt wrapper function that auto-commits and uploads logs on shutdown.
 * @param {object} deps - Dependencies
 * @param {object} deps.cleanupContext - Mutable context object with tempDir, argv, branchName, prNumber, owner, repo
 * @param {Function} deps.checkForUncommittedChanges - Tool-specific function to check and commit changes
 * @param {boolean} deps.shouldAttachLogs - Whether --attach-logs is enabled
 * @param {Function} deps.attachLogToGitHub - Function to upload log to GitHub PR
 * @param {Function} deps.getLogFile - Function that returns the current log file path
 * @param {Function} deps.sanitizeLogContent - Function to sanitize log content before upload
 * @param {object} deps.$ - Shell command runner
 * @param {Function} deps.log - Logging function
 * @returns {Function} Async interrupt wrapper
 */
export const createInterruptWrapper = ({ cleanupContext, checkForUncommittedChanges, shouldAttachLogs, attachLogToGitHub, getLogFile, sanitizeLogContent, $, log, getLastProgress = getLastSolveProgress, prepareUpload = prepareInterruptedLogUpload }) => {
  return async (signal = 'SIGINT') => {
    const ctx = cleanupContext;
    if (!ctx.tempDir || !ctx.argv) return;

    // Docker can send SIGKILL if cleanup outlasts the stop grace period.
    const verbose = ctx.argv.verbose || false;
    const startedAt = Date.now();
    const trace = async message => {
      if (verbose) await log(`[interrupt] +${Date.now() - startedAt}ms ${message}`, { verbose: true });
    };
    await trace('handler entered');

    const interruption = `Session interrupted by user (${signal})`;
    await log(`\n⚠️  ${interruption}`);
    const lastPhase = describeSolveProgressForDiagnostics(getLastProgress());
    if (lastPhase) await log(`🛑 Stopped by operator (${signal}) during ${lastPhase}`);

    // Always auto-commit uncommitted changes on interrupt to preserve work
    if (ctx.branchName) {
      await trace('auto-commit: start');
      try {
        await checkForUncommittedChanges(
          ctx.tempDir,
          ctx.owner,
          ctx.repo,
          ctx.branchName,
          $,
          log,
          true, // always autoCommit on interrupt to preserve work
          false // no autoRestart
        );
        await trace('auto-commit: done');
      } catch (commitError) {
        await log(`⚠️  Could not auto-commit changes on interrupt: ${commitError.message}`, {
          level: 'warning',
        });
      }
    }

    // Issue #2182: An interrupt ends the working session, so the pull request must go back to
    // "ready for review" exactly like a normal session end. This runs before the log upload
    // on purpose: it is two fast gh calls, while attaching a multi-MB log can be cut off by
    // the isolation backend's SIGKILL (#2052). A pull request left in draft can never be
    // merged by --auto-merge, so restoring it is the more important of the two.
    try {
      const { restorePullRequestsLeftInDraft } = await import('./pr-draft-state.lib.mjs');
      await trace('draft-restore: start');
      await restorePullRequestsLeftInDraft({ $, log, reason: `session interrupted (${signal})` });
      await trace('draft-restore: done');
    } catch (restoreError) {
      await log(`⚠️  Could not restore pull request draft state on interrupt: ${restoreError.message}`, {
        level: 'warning',
      });
    }

    // Upload logs if --attach-logs is enabled and we have a PR
    if (shouldAttachLogs && ctx.prNumber && ctx.owner && ctx.repo) {
      await log('📎 Uploading interrupted session logs to Pull Request...');
      await trace('log-upload: start');
      try {
        // Upload only the part not uploaded yet to conserve the stop grace period.
        let upload = { logFile: getLogFile(), tail: false };
        try {
          upload = await prepareUpload({ logFile: getLogFile() });
          if (upload.tail) await log(`📎 Uploading ${upload.description}`);
        } catch (tailError) {
          await log(`⚠️  Could not prepare the log tail, uploading the whole log: ${tailError.message}`, { level: 'warning' });
        }
        await attachLogToGitHub({
          logFile: upload.logFile,
          ...(upload.tail ? { customTitle: '🤖 Interrupted session log (tail since the last upload)' } : {}),
          targetType: 'pr',
          targetNumber: ctx.prNumber,
          owner: ctx.owner,
          repo: ctx.repo,
          $,
          log,
          sanitizeLogContent,
          verbose: ctx.argv.verbose || false,
          errorMessage: `${interruption}${lastPhase ? ` — stopped by operator during ${lastPhase}` : ''}${upload.tail ? `. This comment holds ${upload.description}.` : ''}`,
          // Issue #1225: Pass model and tool info for PR comments
          requestedModel: ctx.argv.model,
          tool: ctx.argv.tool || 'claude',
        });
        await trace('log-upload: done');
      } catch (uploadError) {
        await log(`⚠️  Could not upload logs on interrupt: ${uploadError.message}`, {
          level: 'warning',
        });
      }
    }
  };
};
