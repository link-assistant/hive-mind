/**
 * Interrupt wrapper factory for signal handling in solve sessions.
 *
 * On SIGINT or SIGTERM, auto-commits uncommitted changes, restores the pull request draft state and
 * uploads session logs if --attach-logs is enabled.
 */

import { sanitizeTerminalText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { markMonitoringEnded } from '../../github/comments/tool-comments.mjs';
import { describeSolveProgressForDiagnostics, getLastSolveProgress } from './progress.mjs';
import { prepareInterruptedLogUpload } from '../../github/logs/log-upload-snapshot.mjs';

/**
 * Creates an interrupt wrapper function that auto-commits and uploads logs on interrupt.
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
  return async (signal = 'interrupt signal') => {
    markMonitoringEnded();
    const ctx = cleanupContext;
    if (!ctx.tempDir || !ctx.argv) return;

    // Issue #2052: the interrupt handler races the isolation backend's grace
    // period — `docker stop` sends SIGTERM, waits for the configured grace period, then SIGKILL. Auto-commit
    // is fast, but attaching a multi-MB log to a Gist/PR can take several seconds
    // and may be cut off by SIGKILL, which is exactly "no log uploaded on stop".
    // These verbose timing traces make the race measurable on the next iteration
    // (they are silent unless --verbose is set).
    const verbose = ctx.argv.verbose || false;
    const startedAt = Date.now();
    const trace = async message => {
      if (verbose) await log(`[interrupt] +${Date.now() - startedAt}ms ${message}`, { verbose: true });
    };
    await trace('handler entered');

    await log(`\n⚠️  Session interrupted (${signal})`);
    // Issue #4091: name what was interrupted. `/stop` can arrive as SIGTERM; the
    // shutdown flag is already set, so the watch loop parks before its next
    // GitHub call and the in-flight check is abandoned, not awaited.
    const lastPhase = describeSolveProgressForDiagnostics(getLastProgress());
    if (lastPhase) await log(`🛑 Interrupted (${signal}) during ${lastPhase}`);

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
        await log(`⚠️  Could not auto-commit changes on interrupt: ${sanitizeTerminalText(commitError?.message ?? 'unknown error')}`, {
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
      const { restorePullRequestsLeftInDraft } = await import('../../github/pulls/pr-draft-state.mjs');
      await trace('draft-restore: start');
      const restored = await restorePullRequestsLeftInDraft({ $, log, reason: `session interrupted (${signal})` });
      if (restored.every(result => result.ok)) await trace('draft-restore: done');
      else await log('⚠️  Pull request draft restoration is unconfirmed. Check the current review state.', { level: 'warning' });
    } catch (restoreError) {
      await log(`⚠️  Could not restore pull request draft state on interrupt: ${sanitizeTerminalText(restoreError?.message ?? 'unknown error')}`, {
        level: 'warning',
      });
    }

    // Upload logs if --attach-logs is enabled and we have a PR
    if (shouldAttachLogs && ctx.prNumber && ctx.owner && ctx.repo) {
      await log('📎 Uploading interrupted session logs to Pull Request...');
      await trace('log-upload: start');
      let upload;
      try {
        // Issue #4091: Docker may escalate to SIGKILL. Upload only the
        // part not uploaded yet, capped, so the upload fits in that window.
        const logFile = getLogFile();
        try {
          upload = await prepareUpload({ logFile });
        } catch (tailError) {
          upload = { logFile, tail: false };
          await log(`⚠️  Could not prepare the log tail, uploading the whole log: ${sanitizeTerminalText(tailError?.message ?? 'unknown error')}`, { level: 'warning' });
        }
        if (upload.tail) await log(`📎 Uploading ${upload.description}`);
        const attached = await attachLogToGitHub({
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
          errorMessage: `Session interrupted (${signal})${lastPhase ? ` — stopped by operator during ${lastPhase}` : ''}${upload.tail ? `. This comment holds ${upload.description}.` : ''}`,
          // Issue #1225: Pass model and tool info for PR comments
          argv: ctx.argv,
          requestedModel: ctx.argv.model,
          tool: ctx.argv.tool || 'claude',
        });
        if (attached === true) await trace('log-upload: done');
        else await log('⚠️  Interrupted session log upload is unconfirmed. Check the PR and preserve the session log.', { level: 'warning' });
      } catch (uploadError) {
        await log(`⚠️  Could not upload logs on interrupt: ${sanitizeTerminalText(uploadError?.message ?? 'unknown error')}`, {
          level: 'warning',
        });
      } finally {
        try {
          await upload?.cleanup?.();
        } catch (error) {
          await log(`⚠️  Could not remove private log tail: ${sanitizeTerminalText(error?.message ?? 'unknown error')}`, { level: 'warning' });
        }
      }
    }
  };
};
