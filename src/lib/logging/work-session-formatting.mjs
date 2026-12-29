import { t } from '../i18n/i18n.mjs';
import { escapeMarkdown } from '../telegram/messages/telegram-markdown.mjs';
import { FAILURE_SESSION_STATUSES, KILLED_SESSION_STATUSES, isKilledSessionStatus, describeExitSignal, describeCommandStartFailure, normalizeExitCode } from '../sessions/status.mjs';
import { EXIT_CODE_HIVE_NO_WORK, EXIT_CODE_HIVE_INCOMPLETE } from '../cli/hive/run-outcome.mjs';
import { EXIT_CODE_SOLVE_NO_CHANGES } from '../cli/solve/exit-codes.mjs';

function text(locale, key, fallback, params = {}) {
  if (!locale) return fallback;
  return t(key, params, { locale });
}

function parseDateValue(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function getSessionCompletionExitCode({ exitCode = null, statusResult = null } = {}) {
  const explicitExitCode = normalizeExitCode(exitCode);
  if (explicitExitCode !== null) return explicitExitCode;

  const statusExitCode = normalizeExitCode(statusResult?.exitCode);
  if (statusExitCode !== null) return statusExitCode;

  const status = String(statusResult?.status || '').toLowerCase();
  if (FAILURE_SESSION_STATUSES.has(status)) return 1;

  return null;
}

/**
 * Decide how a completed session should be presented: success, generic failure,
 * or an explicit kill (OOM/SIGKILL/SIGTERM/…). A session counts as "killed"
 * when its exit code is a signal exit (>128) or its status is one of the kill
 * statuses. This is what stops a SIGKILLed /solve from ever being labelled
 * "finished successfully" (issue #1927, requirement #1).
 *
 * @param {Object} params
 * @param {number|null} params.exitCode - Resolved final exit code
 * @param {string|null} [params.status] - Session status string, if known
 * @returns {{ failed: boolean, killed: boolean, signal: object|null }}
 */
export function classifySessionOutcome({ exitCode = null, status = null, command = null } = {}) {
  const code = normalizeExitCode(exitCode);
  const signal = describeExitSignal(code);
  const killedByStatus = isKilledSessionStatus(status);
  const killed = Boolean(signal) || killedByStatus;
  const failed = killed || (code !== null && code !== 0) || FAILURE_SESSION_STATUSES.has(String(status || '').toLowerCase());
  // Issue #3211: `failed` stays true for the nonzero exit, but a solve that
  // finished without changes is not a crash; callers that count or clean up
  // failures (docker keep policy, /queue history) check `noChanges` (#3215).
  const noChanges = failed && !killed && command === 'solve' && code === EXIT_CODE_SOLVE_NO_CHANGES;
  return { failed, killed, signal, noChanges };
}

export { KILLED_SESSION_STATUSES };

export function formatSessionDurationSeconds(seconds) {
  const totalSeconds = Math.max(0, Math.round(Number(seconds) || 0));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const remainingSeconds = totalSeconds % 60;
  const parts = [];

  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (remainingSeconds > 0 || parts.length === 0) parts.push(`${remainingSeconds}s`);

  return parts.join(' ');
}

/** @telegram-markdown Telegram legacy-Markdown text (issue #3505). */
export function formatStartingWorkSessionMessage({ sessionName = null, isolationBackend = null, infoBlock = '', locale = null } = {}) {
  const header = text(locale, 'telegram.work_session_starting', '🔄 Starting...');
  const details = infoBlock ? `\n\n${infoBlock}` : '';
  // Issue #1946: for isolation backends the session UUID is known *before* the
  // (potentially long, multi-GB) container/image preparation finishes, so
  // surface it together with the isolation backend right away. This makes the
  // session addressable by /watch, /log and /status while it is still starting,
  // instead of leaving an info-less "Starting..." up for the whole image pull.
  if (!sessionName) return `${header}${details}`;
  const sessionLabel = text(locale, 'telegram.session_label', 'Session');
  const isolationLabel = text(locale, 'telegram.isolation_label', 'Isolation');
  const isolationInfo = isolationBackend ? `\n🔒 ${isolationLabel}: \`${isolationBackend}\`` : '';
  return `${header}\n\n📊 ${sessionLabel}: \`${sessionName}\`${isolationInfo}${details}`;
}

/** @telegram-markdown Telegram legacy-Markdown text (issue #3505). */
export function formatExecutingWorkSessionMessage({ sessionName = 'unknown', executionUuid = null, isolationBackend = null, infoBlock = '', locale = null, header = null } = {}) {
  const sessionLabel = text(locale, 'telegram.session_label', 'Session');
  const isolationLabel = text(locale, 'telegram.isolation_label', 'Isolation');
  const isolationInfo = isolationBackend ? `\n🔒 ${isolationLabel}: \`${isolationBackend}\`` : '';
  const details = infoBlock ? `\n\n${infoBlock}` : '';
  // Issue #2154: `$ --list` identifies an execution by start-command's own UUID,
  // which is *not* the session name shown above it. Printing only one of the two
  // left the operator unable to match a running task to the session list. The
  // line is omitted entirely when start-command reported no UUID, so a session
  // never carries an empty label.
  const executionLabel = text(locale, 'telegram.execution_label', 'Execution');
  const executionInfo = executionUuid ? `\n🆔 ${executionLabel}: \`${executionUuid}\`` : '';
  // Issue #3326: `/fix` replaces the header with its live progress status.
  return `${header || text(locale, 'telegram.work_session_executing', '⏳ Executing...')}\n\n📊 ${sessionLabel}: \`${sessionName}\`${executionInfo}${isolationInfo}${details}`;
}

/**
 * Render the reply for a work session that never started (issue #2154).
 *
 * The previous reply was the raw runner error in a code fence and nothing else.
 * Two things were missing, and both were reported as separate symptoms of the
 * same incident:
 *
 *   - **The session UUID.** It was generated before the launch and shown in the
 *     "🔄 Starting..." message, but the failure reply *overwrote* that message,
 *     so the only identifier the task ever had was destroyed by its own error
 *     report. Nothing then connected the Telegram thread to the bot log lines,
 *     to the session store, or to a `--log <uuid>` lookup.
 *   - **Why the task is missing from `--list`.** A failed launch produces no
 *     container, so the session is untracked and never appears in the listing.
 *     Without saying so, the reply reads as if the task were running somewhere.
 *
 * @param {Object} params
 * @param {string} [params.commandName] - Command the user invoked (`solve`, `hive`, …)
 * @param {string|null} [params.sessionName] - Session UUID, when one was generated
 * @param {string|null} [params.isolationBackend]
 * @param {string} [params.infoBlock]
 * @param {string} [params.error] - Runner error text
 * @param {string|null} [params.locale]
 * @param {boolean} [params.listedInQueue] - Whether the failure is recorded in Telegram's queue history
 * @returns {string} Markdown reply
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2154
 * @telegram-markdown
 */
export function formatFailedLaunchMessage({ commandName = 'command', sessionName = null, executionUuid = null, isolationBackend = null, infoBlock = '', error = '', locale = null, listedInQueue = false } = {}) {
  const header = text(locale, 'telegram.error_executing_command', `❌ Error executing ${commandName} command`, { commandName });
  const sessionLabel = text(locale, 'telegram.session_label', 'Session');
  const isolationLabel = text(locale, 'telegram.isolation_label', 'Isolation');
  const sessionLine = sessionName ? `\n📊 ${sessionLabel}: \`${sessionName}\`` : '';
  const isolationLine = isolationBackend ? `\n🔒 ${isolationLabel}: \`${isolationBackend}\`` : '';
  const body = String(error ?? '').trim() || 'unknown error';
  const launchNote = listedInQueue ? text(locale, 'telegram.work_session_launch_failure_listed', 'The work session was not launched. See `/queue` for recent failures. `--list` shows executions recorded by start-command.') : text(locale, 'telegram.work_session_not_launched', 'The work session was not launched, so it has no log and is not listed by `--list`.');
  const executionLine = executionUuid ? `\n🆔 ${text(locale, 'telegram.execution_label', 'Execution')}: \`${executionUuid}\`` : '';
  const notLaunched = sessionName && !executionUuid ? `\n\n${launchNote}` : '';
  const details = infoBlock ? `\n\n${infoBlock}` : '';
  return `${header}:${sessionLine}${executionLine}${isolationLine}\n\n\`\`\`\n${body}\n\`\`\`${notLaunched}${details}`;
}

/**
 * Append an extra "Pull request:" line to an existing infoBlock when an issue's
 * /solve session has produced a PR. Idempotent — already present URLs are not
 * duplicated.
 *
 * @param {string} infoBlock - Existing infoBlock (already contains an Issue: line)
 * @param {string|null} pullRequestUrl - PR URL discovered after the session completed
 * @returns {string} New infoBlock
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1688
 * @telegram-markdown
 */
export function appendPullRequestLine(infoBlock, pullRequestUrl, { locale = null } = {}) {
  if (!pullRequestUrl || !infoBlock) return infoBlock || '';
  if (infoBlock.includes(pullRequestUrl) || infoBlock.includes(escapeMarkdown(pullRequestUrl))) return infoBlock;
  // Issue #1801: escape underscores/asterisks so Markdown parser doesn't open
  //   an entity on URLs like .../save_visiogetbb/pull/8 that the Issue: line
  //   above already had escaped at buildTelegramInfoBlock time.
  return insertInfoBlockUrlLine(infoBlock, `${text(locale, 'telegram.info_pull_request_label', 'Pull request')}: ${escapeMarkdown(pullRequestUrl)}`, { locale });
}

/** Place the confirmed issue immediately before the PR, above options. */
export function appendIssueLine(infoBlock, issueUrl, { locale = null } = {}) {
  if (!infoBlock || issueUrl === undefined) return infoBlock || '';
  const label = text(locale, 'telegram.info_issue_label', 'Issue');
  const pull = text(locale, 'telegram.info_pull_request_label', 'Pull request');
  const lines = infoBlock.split('\n').filter(line => ![label, 'Issue'].some(key => line.startsWith(key + ': ')));
  if (!issueUrl) return lines.join('\n');
  const issue = `${label}: ${escapeMarkdown(issueUrl)}`;
  const index = lines.findIndex(line => [pull, 'Pull request'].some(key => line.startsWith(key + ': ')));
  if (index < 0) return insertInfoBlockUrlLine(lines.join('\n'), issue, { locale });
  lines.splice(index, 0, issue);
  return lines.join('\n');
}

/**
 * Insert `line` right after the info block's last URL line (`Repository:`,
 * `Issue:`, `Pull request:`, `URL:`), so links stay together above the options.
 * Issue #3469: `/fix` starts on a `Repository:` line and later learns its issue
 * and pull request; both used to land after the options.
 */
export function insertInfoBlockUrlLine(infoBlock, line, { locale = null } = {}) {
  if (!line) return infoBlock || '';
  if (!infoBlock) return line;
  const lines = infoBlock.split('\n');
  let lastUrlLineIdx = -1;
  const urlLabels = ['Repository', 'Issue', 'Pull request', 'URL'];
  if (locale) {
    urlLabels.push(t('telegram.info_issue_label', {}, { locale }));
    urlLabels.push(t('telegram.info_pull_request_label', {}, { locale }));
    urlLabels.push(t('telegram.info_url_label', {}, { locale }));
    urlLabels.push(t('telegram.fix.issue_label', {}, { locale }));
  }
  for (let i = 0; i < lines.length; i++) {
    if (urlLabels.some(label => lines[i].startsWith(`${label}: `))) {
      lastUrlLineIdx = i;
    }
  }
  if (lastUrlLineIdx === -1) {
    return `${infoBlock}\n${line}`;
  }
  const before = lines.slice(0, lastUrlLineIdx + 1);
  const after = lines.slice(lastUrlLineIdx + 1);
  return [...before, line, ...after].join('\n');
}

// Issue #2303: the diagnosed kill cause, named in the headline.
const KILL_CAUSE_LABELS = { 'out-of-memory': 'out of memory', 'disk-full': 'disk full', 'forced-kill': 'forced kill' };

/** @telegram-markdown Telegram legacy-Markdown text (issue #3505). */
export function formatSessionCompletionMessage({ sessionName, sessionInfo, statusResult = null, observedEndTime = new Date(), exitCode = null, infoBlock = '', pullRequestUrl = null, pullRequestState = null, extraSections = [], locale = null, resumedAs = null, recoveryCount = null, launchUnobserved = false, stoppedByOperator = false, killCause = null } = {}) {
  const finalExitCode = getSessionCompletionExitCode({ exitCode, statusResult });
  const outcome = classifySessionOutcome({ exitCode: finalExitCode, status: statusResult?.status || null });
  const { failed, killed, signal } = outcome;
  const messageLocale = locale || sessionInfo?.locale || null;
  // Issue #1927: a killed session (OOM/SIGKILL/SIGTERM) must never read as a
  // success, and the signal/reason is surfaced explicitly so an operator can
  // tell an out-of-memory kill apart from an ordinary non-zero exit.
  // Issue #2052: when the operator explicitly requested a stop (e.g. Telegram
  // `/stop <uuid>` → `docker stop` → SIGTERM then SIGKILL), the resulting signal
  // exit (143/137) must NOT read as "out of memory or forced kill". A user stop
  // is an orderly, intentional termination, so surface it as such regardless of
  // which signal actually delivered the kill.
  const stopRequestedByUser = Boolean(stoppedByOperator || sessionInfo?.stopRequestedByUser);
  const pullRequestMerged = pullRequestState?.merged === true || Boolean(pullRequestState?.mergedAt);
  let statusEmojiOverride = null;
  let statusText;
  // Issue #2408: how many automatic recoveries this work has needed so far — a
  // recovery session inherits the counter of the session it replaced.
  const recoveries = Number.isFinite(recoveryCount) ? recoveryCount : sessionInfo?.killRecoveryResumed && Number.isFinite(sessionInfo?.killRecoveryAttempts) ? sessionInfo.killRecoveryAttempts : 0;
  if (resumedAs) {
    // Issue #2301: a recovery session was started for this work, so the work is
    // not finished. Neither "finished successfully" nor "failed" is true yet;
    // the recovery session edits this message again when it actually ends.
    // Issue #2408: that is a warning, not a failure and not a neutral state.
    statusEmojiOverride = '⚠️';
    if (killed && !signal) {
      // Issue #2303: a kill without a signal exit has no real exit code (the 1 is a sentinel), so name the kill and its cause.
      const causeLabel = KILL_CAUSE_LABELS[killCause] || null;
      const causeSuffix = causeLabel ? ` (${causeLabel})` : '';
      statusText = text(messageLocale, 'telegram.work_session_recovering_from_kill', `Work session still in progress: recovering from a kill${causeSuffix}`, { causeSuffix });
    } else {
      statusText = text(messageLocale, 'telegram.work_session_recovering', `Work session still in progress: recovering from exit code ${finalExitCode}`, { exitCode: finalExitCode ?? '' });
    }
  } else if (stopRequestedByUser && (killed || statusResult?.status === 'stopped')) {
    const showCode = finalExitCode !== null && !(!signal && finalExitCode === 1);
    const exitSuffix = showCode ? ` (exit code: ${finalExitCode})` : '';
    // The template already says "by user". Drop '*' in the name because
    // Telegram cannot escape it inside a bold Markdown span.
    const requestedBy = sessionInfo?.stopRequestedBy ? ` (${String(sessionInfo.stopRequestedBy).replace(/\*/g, '')})` : '';
    statusEmojiOverride = '🛑';
    statusText = text(messageLocale, 'telegram.work_session_stopped', `Work session stopped by user${requestedBy}${exitSuffix}`, { requestedBy, exitCode: finalExitCode ?? '', signal: signal?.signal ?? '', exitSuffix });
  } else if (sessionInfo?.launchGate?.phase === 'expired') {
    statusEmojiOverride = '⚠️';
    statusText = text(messageLocale, 'telegram.work_session_setup_expired', 'Docker setup timed out before the command started (exit code 124).');
  } else if (finalExitCode === null && !killed && (sessionInfo?.killRecoveryResumed || sessionInfo?.recoveryLifecycle)) {
    statusEmojiOverride = '⚠️';
    statusText = 'Work session ended; final outcome could not be confirmed';
  } else if (finalExitCode === null && !failed && !killed && Number.isFinite(sessionInfo?.trackingExpiredAfterMs)) {
    // Issue #3215: a screen session without isolation was only tracked for a
    // fixed time and reported no exit status; it may still be running.
    const minutes = Math.round(sessionInfo.trackingExpiredAfterMs / 60000);
    statusEmojiOverride = 'ℹ️';
    statusText = text(messageLocale, 'telegram.work_session_tracking_expired', `Stopped tracking the work session after ${minutes} minutes without an exit status; it may still be running in its screen session`, { minutes });
  } else if (finalExitCode === null && !failed && !killed) {
    // Issue #3209: no exit code is not a success. A session whose execution was
    // never observed (still launching, or never started) says so explicitly.
    statusEmojiOverride = '⚠️';
    statusText = launchUnobserved ? text(messageLocale, 'telegram.work_session_never_observed', 'Work session status unknown: the session was never observed running') : text(messageLocale, 'telegram.work_session_status_unknown', 'Work session ended, but its exit status is unknown');
  } else if (!failed && recoveries > 0) {
    // Issue #2408: the work completed, but only because it was recovered.
    statusEmojiOverride = '⚠️';
    statusText = text(messageLocale, 'telegram.work_session_recovered', 'Work session finished successfully after automatic recovery');
  } else if ((failed || killed) && pullRequestMerged) {
    // Issue #2117: the runner's exit code is still authoritative and must not
    // be hidden, but calling the entire session "failed" contradicts the
    // externally verified result when its pull request has already merged.
    // Describe both outcomes so operators know the requested goal completed
    // and that a later orchestration failure still needs investigation.
    // Issue #2498: the same holds for a kill after the merge — the work is
    // done, so it is neither "killed" nor something to recover.
    statusEmojiOverride = '⚠️';
    statusText = text(messageLocale, 'telegram.work_session_merged_but_failed', `Pull request merged, but the work session exited with code: ${finalExitCode ?? 'unknown'}`, { exitCode: finalExitCode ?? 'unknown' });
  } else if (killed) {
    // A real signal exit is always >128; an exit code of exactly 1 on a
    // status-only kill (process vanished, code unknown) is a synthesized failure
    // sentinel, so suppress the misleading "(exit code: 1)" in that case.
    const showCode = finalExitCode !== null && !(!signal && finalExitCode === 1);
    const exitSuffix = showCode ? ` (exit code: ${finalExitCode})` : '';
    // Issue #2303: a kill without a signal exit (container removed from under the session) names its diagnosed cause.
    const causeLabel = KILL_CAUSE_LABELS[killCause] || null;
    const reason = signal ? signal.reason : causeLabel ? `killed (${causeLabel})` : 'killed';
    statusText = text(messageLocale, 'telegram.work_session_killed', `Work session ${reason}${exitSuffix}`, { reason, exitCode: finalExitCode ?? '', signal: signal?.signal ?? '', exitSuffix });
  } else if (sessionInfo?.command === 'hive' && (finalExitCode === EXIT_CODE_HIVE_NO_WORK || finalExitCode === EXIT_CODE_HIVE_INCOMPLETE)) {
    statusEmojiOverride = '⚠️';
    statusText = finalExitCode === EXIT_CODE_HIVE_NO_WORK ? text(messageLocale, 'telegram.work_session_hive_no_work', 'No issues processed; check the log for skipped issues or blockers. To continue issues with existing PRs, use `--no-skip-issues-with-prs --auto-continue`') : text(messageLocale, 'telegram.work_session_hive_incomplete', 'Hive session ended with issues still waiting; check the log for blockers');
  } else if (sessionInfo?.command === 'solve' && finalExitCode === EXIT_CODE_SOLVE_NO_CHANGES) {
    // Issue #3211: the run finished, but changed nothing; neither a success nor a crash.
    statusEmojiOverride = '⚠️';
    statusText = text(messageLocale, 'telegram.work_session_no_changes', 'Work session finished without changes; see the pull request comment for the reason');
  } else if (failed) {
    statusText = text(messageLocale, 'telegram.work_session_failed', `Work session failed (exit code: ${finalExitCode})`, { exitCode: finalExitCode });
    // Issue #2887: 126/127 mean the command never ran; say so rather than leave
    // a bare exit code that reads as if the tool itself failed.
    const startFailure = describeCommandStartFailure(finalExitCode)?.reason;
    if (startFailure === 'command-not-found') statusText += `: ${text(messageLocale, 'telegram.work_session_command_not_found', 'command not found (the program the session was asked to run does not exist)')}`;
    else if (startFailure === 'command-not-executable') statusText += `: ${text(messageLocale, 'telegram.work_session_command_not_executable', 'command not executable (the program the session was asked to run cannot be executed)')}`;
  } else {
    statusText = text(messageLocale, 'telegram.work_session_finished', 'Work session finished successfully');
  }
  if (recoveries > 0) statusText += ` (${text(messageLocale, 'telegram.work_session_recoveries', `automatic recoveries: ${recoveries}`, { count: recoveries })})`;
  const durationLabel = text(messageLocale, 'telegram.duration_label', 'Duration');
  const sessionLabel = text(messageLocale, 'telegram.session_label', 'Session');
  const isolationLabel = text(messageLocale, 'telegram.isolation_label', 'Isolation');
  const isolationInfo = sessionInfo?.isolationBackend ? `\n🔒 ${isolationLabel}: \`${sessionInfo.isolationBackend}\`` : '';
  // Issue #2154: the completion reply is the last word the Telegram thread has
  // on a task, and the handle an operator uses afterwards to fetch its log. Keep
  // start-command's execution UUID (the one `$ --list` prints) next to the
  // session UUID, so the finished task can still be found in the session list.
  const executionLabel = text(messageLocale, 'telegram.execution_label', 'Execution');
  const executionUuid = sessionInfo?.executionUuid || statusResult?.uuid || null;
  // Issue #2408: a recovery launched fresh writes a new log, so name the earlier ones too.
  const previousExecutions = (Array.isArray(sessionInfo?.previousExecutionUuids) ? sessionInfo.previousExecutionUuids : []).filter(uuid => uuid && uuid !== executionUuid);
  const earlierExecutions = previousExecutions.length > 0 ? ` (${text(messageLocale, 'telegram.execution_earlier', 'earlier logs')}: ${previousExecutions.map(uuid => `\`${uuid}\``).join(', ')})` : '';
  const executionInfo = executionUuid ? `\n🆔 ${executionLabel}: \`${executionUuid}\`${earlierExecutions}` : '';
  // Issue #2301: after a recovery session the duration covers the whole work.
  const startTime = parseDateValue(sessionInfo?.rootStartTime) || parseDateValue(statusResult?.startTime) || parseDateValue(sessionInfo?.startTime) || observedEndTime;
  const endTime = parseDateValue(statusResult?.endTime) || observedEndTime;
  const durationSeconds = Math.max(0, (endTime.getTime() - startTime.getTime()) / 1000);
  let resolvedInfoBlock = infoBlock || sessionInfo?.infoBlock || '';
  // Issue #1688: When the agent created a PR for an issue-driven /solve, append
  //   a 'Pull request:' line so the completion message includes both Issue and PR links.
  if (pullRequestUrl) resolvedInfoBlock = appendPullRequestLine(resolvedInfoBlock, pullRequestUrl, { locale: messageLocale });
  if (sessionInfo?.resolvedIssueUrl) resolvedInfoBlock = appendIssueLine(resolvedInfoBlock, sessionInfo.resolvedIssueUrl, { locale: messageLocale });
  const details = resolvedInfoBlock ? `\n\n${resolvedInfoBlock}` : '';

  // Issue #2301: the work keeps the id it was started with. A recovery session
  // (see lib/sessions/kill/resume.mjs) runs under its own id, which is listed on
  // its own line so the Telegram thread still names the session it began with.
  const rootSessionName = sessionInfo?.rootSessionName || sessionName || 'unknown';
  const recoverySessionName = resumedAs || (sessionName && sessionName !== rootSessionName ? sessionName : null);
  const recoveryInfo = recoverySessionName && recoverySessionName !== rootSessionName ? `\n🔁 ${text(messageLocale, 'telegram.session_recovery_label', 'Recovery session')}: \`${recoverySessionName}\`` : '';

  const statusEmoji = statusEmojiOverride || (failed ? '❌' : '✅');
  let message = `${statusEmoji} *${statusText}*\n\n`;
  message += `⏱️ ${durationLabel}: ${formatSessionDurationSeconds(durationSeconds)}\n`;
  message += `📊 ${sessionLabel}: \`${rootSessionName}\`${recoveryInfo}${executionInfo}${isolationInfo}${details}`;

  // Issue #594: --show-limits virtual option appends snapshot/delta sections
  // (Markdown code blocks) below the standard completion details.
  const mergedWithRunnerFailureSection = failed && !killed && pullRequestMerged ? [`✅ ${text(messageLocale, 'telegram.work_session_merged_success', 'The requested pull request was merged successfully.')}`, `⚠️ ${text(messageLocale, 'telegram.work_session_runner_also_failed', 'The runner also failed; its exit code is preserved for investigation.')}`].join('\n') : null;
  const extras = [mergedWithRunnerFailureSection, ...(Array.isArray(extraSections) ? extraSections : [])].filter(Boolean);
  if (extras.length > 0) {
    message += `\n\n${extras.join('\n\n')}`;
  }

  return message;
}
