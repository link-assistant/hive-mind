#!/usr/bin/env node

/**
 * Issue #2301: what the pull request says when the log could not be published.
 *
 * In link-foundation/meta-language#196 the AI session failed, the 165 MB log hit
 * "RPC failed; HTTP 408" on its only upload attempt, and `attachLogToGitHub`
 * returned false without posting anything. The pull request was left with the
 * automation-stop comment alone, which told the reader to "Review the attached
 * working session log", but no log had been attached.
 *
 * Posting a truncated log instead is not allowed (issue #1678: reviewers mistake
 * partial content for the complete trace). So the comment carries no log
 * content. It states the outcome, the session error if there was one, why every
 * upload attempt failed, and where the complete log is kept.
 *
 * It also serves multi-part uploads: {@link formatLogLinkLines} lists every part.
 */

import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentHost } from '../../git-hosting/context.mjs';
import { sanitizeTerminalText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { isEphemeralContainer, resolveCiRunUrl } from '../ci/ci-run-url.mjs';
import { GH_UPLOAD_LOG_FIXED_VERSION, GH_UPLOAD_LOG_LONG_RUN_ISSUE_URL, GH_UPLOAD_LOG_REFUSAL_ISSUE_URL, detectGhUploadLogSanitizerRefusal } from './gh-upload-log-refusal.mjs';
import { detectExecutionContext } from '../../cli/solve/resource-sampling.mjs';
import { writeSanitizedPublicationFile } from '../../logging/sanitize/token-sanitization.mjs';
import { LOG_UPLOAD_FAILED_MARKER, SOLUTION_DRAFT_FAILED_MARKER, SOLUTION_DRAFT_LOG_MARKER, buildSessionEndFooter, postTrackedCommentFromFile } from '../comments/tool-comments.mjs';

const formatSize = bytes => (bytes >= 1024 * 1024 ? `${Math.round(bytes / 1024 / 1024)} MB` : `${Math.round(bytes / 1024)} KB`);

/**
 * Markdown link lines for an uploaded log: one line, or one line per part when
 * the log was published as several parts.
 * @param {Object} params
 * @param {Object} params.uploadResult - Result of uploadLogWithGhUploadLog.
 * @param {string} params.logUrl - URL chosen for a single upload.
 * @param {string} params.label - Link text, e.g. "View complete failure log".
 * @param {Function} params.selectUrl - Picks the URL for one part (selectLogUploadUrl).
 * @returns {string}
 */
export const formatLogLinkLines = ({ uploadResult, logUrl, label, selectUrl }) => {
  const parts = Array.isArray(uploadResult?.parts) ? uploadResult.parts : [];
  if (parts.length < 2) return `- [${label}](${logUrl})`;
  return parts.map((part, index) => `- [${label}: part ${index + 1} of ${parts.length}](${selectUrl(part) || part.url})`).join('\n');
};

/**
 * Issue #2400: where the log file actually lives.
 *
 * On link-assistant/hive-mind#2398 the comment said the log "is kept on the
 * machine that ran this session" and named `/home/box/<uuid>.log`, but that path
 * was inside a Docker-isolated task container, which start-command removed six
 * seconds later because the session exited 0. `ls` on the host found nothing.
 * The isolation runner exports `HIVE_MIND_PARENT_SESSION_ID` to every
 * Docker-isolated task (lib/docker/isolation/index.mjs), so it identifies that case.
 *
 * A `docker run --rm` container (the Formal AI draft workflow) says so through
 * `HIVE_MIND_EPHEMERAL_CONTAINER`: no path inside it outlives the session, so
 * none is named. Every kind carries `runUrl` when the session belongs to a CI
 * run ({@link resolveCiRunUrl}), whose artifacts hold the log.
 *
 * @param {Object} [options]
 * @param {Object} [options.env=process.env]
 * @param {Function} [options.detectContext=detectExecutionContext] - injectable for tests
 * @returns {{kind: 'ephemeral-container'} | {kind: 'isolated-container', sessionId: string} | {kind: 'container', runtime: string|null} | {kind: 'host'}} with an optional `runUrl`
 */
export const describeLogFileLocation = ({ env = process.env, detectContext = detectExecutionContext } = {}) => {
  const runUrl = resolveCiRunUrl(env);
  const withRun = location => (runUrl ? { ...location, runUrl } : location);
  if (isEphemeralContainer(env)) return withRun({ kind: 'ephemeral-container' });
  const sessionId = String(env?.HIVE_MIND_PARENT_SESSION_ID || '').trim();
  if (sessionId) return withRun({ kind: 'isolated-container', sessionId });
  const context = detectContext({ env });
  if (context?.inContainer) return withRun({ kind: 'container', runtime: context.runtime || null });
  return withRun({ kind: 'host' });
};

const runLinkLine = location => (location?.runUrl ? `\nThe log is also an artifact of the [workflow run](${location.runUrl}).` : '');

/**
 * Markdown that tells the reader how to reach `logFile` given where it lives.
 * @param {string} logFile
 * @param {Object} location - {@link describeLogFileLocation} result
 * @returns {string}
 */
const formatLogLocationSection = (logFile, location) => {
  if (location?.kind === 'ephemeral-container') {
    if (location.runUrl) return `The complete log was written inside the container that ran this session, which was removed when the session ended. It is kept as an artifact of the [workflow run](${location.runUrl}): open the run and download the log artifact.`;
    return 'The complete log was written inside the container that ran this session, which was removed when the session ended, so no copy of it is left to publish.';
  }
  if (location?.kind === 'isolated-container') {
    const id = location.sessionId;
    return `The complete log was written inside the isolated Docker container of session \`${id}\`:
\`\`\`
${logFile}
\`\`\`
That path exists only inside the container, not on the host. The container is removed when the session finishes successfully and kept when it fails; while it is kept, copy the log out on the host with:
\`\`\`bash
docker cp "${id}:${logFile}" .
\`\`\`
The console output of the session stays on the host either way: send \`/log ${id}\` to the Telegram bot, or run \`$ --status ${id}\` on the host to find its log file.${runLinkLine(location)}`;
  }
  const where = location?.kind === 'container' ? `inside the ${location.runtime ? `${location.runtime} ` : ''}container that ran this session (the path exists only while that container exists)` : 'on the machine that ran this session';
  return `The complete log is kept ${where}:
\`\`\`
${logFile}
\`\`\`${runLinkLine(location)}`;
};

/**
 * Console lines for the same information, printed next to the upload error.
 * @param {string} logFile
 * @param {Object} [location] - {@link describeLogFileLocation} result
 * @returns {Array<string>}
 */
export const formatLogLocationConsoleLines = (logFile, location = describeLogFileLocation()) => {
  const runLines = location?.runUrl ? [`  🔗 The log is also an artifact of the workflow run: ${location.runUrl}`] : [];
  if (location?.kind === 'ephemeral-container') return [`  📁 Full log is at ${logFile} until this container is removed at the end of the session`, ...runLines];
  if (location?.kind === 'isolated-container') {
    const id = location.sessionId;
    return [`  📁 Full log remains available inside isolated container ${id} at: ${logFile}`, `  ℹ️  The container is removed when the session succeeds; the host keeps the console log (/log ${id} in Telegram, or $ --status ${id}).`, ...runLines];
  }
  if (location?.kind === 'container') return [`  📁 Full log remains available inside this ${location.runtime ? `${location.runtime} ` : ''}container at: ${logFile}`, ...runLines];
  return [`  📁 Full log remains available locally at: ${logFile}`, ...runLines];
};

/**
 * Build the comment posted when the complete log could not be uploaded.
 * @param {Object} params
 * @param {string|null} [params.errorMessage] - Why the session itself failed, if it did.
 * @param {string|null} [params.failureReason] - Why the upload failed (summarized gh-upload-log output).
 * @param {number|null} [params.attempts] - How many upload attempts were made.
 * @param {number} params.logSizeBytes
 * @param {string} params.logFile - Where the complete log is kept.
 * @param {boolean} [params.isPublic=true] - Visibility the upload would have had.
 * @param {string} [params.failureAction=''] - Extra section for failures (e.g. "what to do next").
 * @param {Object} [params.location] - Where `logFile` lives ({@link describeLogFileLocation}).
 * @returns {string}
 */
export const buildLogUploadFailureComment = ({ sanitizationBlocked = false, errorMessage = null, failureReason = null, attempts = null, logSizeBytes, logFile, isPublic = true, failureAction = '', location = describeLogFileLocation(), sessionEndFooter = buildSessionEndFooter() }) => {
  const heading = errorMessage ? `## 🚨 ${SOLUTION_DRAFT_FAILED_MARKER}\nThe automated solution draft encountered an error:\n\`\`\`\n${errorMessage}\n\`\`\`${failureAction || ''}\n\n### ⚠️ ${LOG_UPLOAD_FAILED_MARKER}` : `## ⚠️ ${SOLUTION_DRAFT_LOG_MARKER}: ${LOG_UPLOAD_FAILED_MARKER}`;
  const attemptText = attempts > 1 ? ` after ${attempts} attempts` : '';
  const reason = failureReason ? `\n\nLast upload error:\n\`\`\`\n${failureReason}\n\`\`\`` : '';
  if (sanitizationBlocked || /credential sanitization failed/i.test(failureReason)) {
    return `${heading}
The complete log (${formatSize(logSizeBytes)}) was blocked before publication. A failed check alone cannot establish whether credentials were present.${reason}

Keep the original private. On the host, verify the retained file covers this entire attempt. If a complete, stable copy exists, run \`hive-manager archive-session FILE\` into a new private file with restricted permissions. Only share the reviewed, sanitized export after a successful exit and verify its attachment on the target. Leave publication blocked if the original is missing or verification fails.

---
${errorMessage ? buildSessionEndFooter() : sessionEndFooter}`;
  }
  // A removed container leaves no file to run gh-upload-log on.
  // Issue #4042: when gh-upload-log's own sanitizer refused the file, the same
  // command refuses it again, so suggest bounded parts (GNU `split --line-bytes`
  // also cuts lines longer than the part size) instead. ERR_LIMIT only comes
  // from gh-upload-log 0.13.1 and older, which an upgrade fixes; ERR_SANITIZATION
  // is the long-run bug (sanitizer #172) that the automatic part upload isolates.
  const visibility = isPublic ? '--public' : '--private';
  const refusal = detectGhUploadLogSanitizerRefusal(failureReason);
  // A 2 MiB part never holds enough of one run to trigger sanitizer #172.
  const partSize = refusal === 'ERR_SANITIZATION' ? '2M' : '20M';
  const uncertain = /Upload unconfirmed/.test(failureReason);
  const publishHint =
    uncertain || location?.kind === 'ephemeral-container'
      ? ''
      : refusal
        ? `
gh-upload-log's own sanitizer refused this file (\`${refusal}\`), so running \`gh-upload-log\` on it again fails the same way. ${refusal === 'ERR_LIMIT' ? `That refusal comes from gh-upload-log 0.13.1 or older (${GH_UPLOAD_LOG_REFUSAL_ISSUE_URL}); upgrade it to ${GH_UPLOAD_LOG_FIXED_VERSION} or later (\`npm install -g gh-upload-log@latest\`), which removes the 64 MiB record and dense base64 limits. Without the upgrade, parts of at most 20 MB, with longer lines cut, get past the record limit:` : refusal === 'ERR_SANITIZATION' ? `A long run of letters or digits (such as zero-filled binary as base64) next to non-ASCII text triggers it (${GH_UPLOAD_LOG_LONG_RUN_ISSUE_URL}); parts of at most 2 MiB stay below that size:` : 'Parts of at most 20 MB may still be accepted:'}
\`\`\`bash
split --line-bytes=${partSize} --numeric-suffixes=1 --additional-suffix=.log "${logFile}" "${logFile}.part-"
for part in "${logFile}".part-*.log; do gh-upload-log "$part" ${visibility}; done
\`\`\``
        : `
To publish it from there:
\`\`\`bash
gh-upload-log "${logFile}" ${visibility}
\`\`\``;
  return `${heading}
The complete ${errorMessage ? 'failure' : 'working session'} log (${formatSize(logSizeBytes)}) ${uncertain ? 'has no verified upload receipt' : 'could not be uploaded'}${attemptText}, so it is not attached here. A partial log is not posted instead, because it could be mistaken for the complete trace.${reason}

${formatLogLocationSection(logFile, location)}${publishHint}

---
${errorMessage ? buildSessionEndFooter() : sessionEndFooter}`;
};

/**
 * Issue #2400: "Log Upload Failed" comments already posted by this process,
 * keyed by target. On link-assistant/hive-mind#2398 the same log failed the same
 * way twice: once when the session ended (15:03:57) and again when the
 * `--attach-logs` safety net retried it (15:06:44). A "✅ Ready to merge"
 * comment was posted in between, so the "latest comment is already a failure
 * report" check from issue #2397 did not apply, and the pull request got two
 * byte-identical failure comments. The retry is kept, because a later attempt
 * can succeed; only the repeated report is suppressed.
 */
const reportedLogUploadFailures = new Map();
const pendingReports = new Map();

const failureTargetKey = ({ owner, repo, targetType = 'pr', targetNumber }) => `${currentHost().name}:${owner}/${repo}#${targetType}:${targetNumber}`;
const failureReportKey = ({ logFile, errorMessage }) => `${logFile || ''}\u0000${errorMessage || ''}`;

/**
 * Forget the failure reports of one target, e.g. after its log was attached, so
 * a later failure is reported again. Without a target, forgets every report
 * (tests).
 * @param {Object} [target] - `{owner, repo, targetType, targetNumber}`
 */
export const forgetLogUploadFailureReports = target => {
  if (!target) reportedLogUploadFailures.clear();
  else reportedLogUploadFailures.delete(failureTargetKey(target));
};

/**
 * Post {@link buildLogUploadFailureComment}. Never throws: a failed post is
 * logged and reported as `false`.
 *
 * A failure that was already reported on the same target for the same log file
 * and the same session error is not posted again (issue #2400); that case
 * returns `true`, because the target already says the log is not attached.
 * @returns {Promise<boolean>} Whether the target carries the report.
 */
export const postLogUploadFailureComment = async ({ $, owner, repo, targetNumber, targetType = 'pr', log, postComment = postTrackedCommentFromFile, ...commentParams }) => {
  const targetKey = failureTargetKey({ owner, repo, targetType, targetNumber });
  const reportKey = failureReportKey(commentParams);
  const earlier = reportedLogUploadFailures.get(targetKey)?.get(reportKey);
  if (earlier?.uncertain) {
    await log('  ⚠️  Could not confirm the previous log failure report. Check the target before retrying.');
    return false;
  }
  if (earlier) {
    await log(`  ℹ️  The "${LOG_UPLOAD_FAILED_MARKER}" comment for this log is already on ${targetType === 'pr' ? 'the pull request' : 'the issue'}${earlier.commentId ? ` (comment id=${earlier.commentId})` : ''}; not posting it again`);
    return true;
  }
  const key = JSON.stringify([targetKey, reportKey]);
  if (pendingReports.has(key)) return pendingReports.get(key);
  const job = publishFailure();
  pendingReports.set(key, job);
  try {
    return await job;
  } finally {
    pendingReports.delete(key);
  }

  async function publishFailure() {
    const bodyFile = join(tmpdir(), 'log-upload-failed-' + randomUUID() + '.md');
    let created = false;
    try {
      await writeSanitizedPublicationFile(bodyFile, buildLogUploadFailureComment(commentParams));
      created = true;
      const posted = await postComment({ $, owner, repo, targetNumber, targetType, bodyFile, verifyReceipt: true });
      const verified = posted?.ok === true && /^[1-9]\d*$/.test(String(posted.commentId));
      if (verified || posted?.uncertain || posted?.ok) {
        if (!reportedLogUploadFailures.has(targetKey)) reportedLogUploadFailures.set(targetKey, new Map());
        reportedLogUploadFailures.get(targetKey).set(reportKey, { commentId: verified ? posted.commentId : null, uncertain: !verified });
      }
      if (verified) {
        await log('  📝 Posted a "' + LOG_UPLOAD_FAILED_MARKER + '" comment explaining why the log is not attached (comment id=' + posted.commentId + ')');
        return true;
      }
      await log('  ❌ Could not post the "' + LOG_UPLOAD_FAILED_MARKER + '" comment: ' + sanitizeTerminalText(posted?.stderr?.toString() || 'unverified reply'));
      return false;
    } catch (error) {
      await log('  ❌ Could not post the "' + LOG_UPLOAD_FAILED_MARKER + '" comment: ' + sanitizeTerminalText(error?.message || 'unknown failure'));
      return false;
    } finally {
      if (created) {
        const fs = await import('node:fs/promises');
        await fs.unlink(bodyFile).catch(error => log('  ⚠️  Could not remove temporary failure notice: ' + sanitizeTerminalText(error.message)));
      }
    }
  }
};
