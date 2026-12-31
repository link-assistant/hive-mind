/**
 * Completion-time reporting for killed and recovered work sessions (issue #2134).
 *
 * Glue between the pieces that do the actual work — kill diagnostics, the
 * on-kill policy, and the pull-request notice — so `lib/sessions/monitor/index.mjs`
 * (already at its `max-lines` budget) gains one call instead of a hundred lines.
 *
 * Two situations are reported, and the Telegram message and the pull request are
 * always given the SAME facts, which is the core complaint in the issue:
 *
 *   - The session was killed → say exactly why (out of memory / disk full /
 *     forced kill) with the evidence behind that verdict.
 *   - The session completed after a child OOM → report the earlier event
 *     separately and make clear that no replacement was launched.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2134
 */

import { attachmentStartBytes, sessionLogStartBytes } from '../recovery-footer.mjs';
import { captureAttemptLog, uploadAttemptLog } from '../../../recovery/attempt-log.mjs';
import { SOLUTION_DRAFT_LOG_MARKER } from '../../github/comments/tool-comments.mjs';
import { Worker } from 'node:worker_threads';
import fs from 'fs/promises';
import { classifySessionOutcome } from '../../logging/work-session-formatting.mjs';
import { buildKillDiagnosticsSection, formatKillDiagnosticsSection, formatKillRecoverySection, KILL_CAUSE_FORCED_KILL, KILL_CAUSE_OUT_OF_MEMORY } from '../kill/diagnostics.mjs';
import { stoppedAttempt } from '../../cli/tasks/failure-signature.mjs';
import { hasMainOom, hasCgroupOom, infrastructureCause } from '../../../recovery/oom.mjs';
import { END_TIME_SOURCE_OBSERVED_AT } from './unobserved-exit.mjs';
import { getOomEventObservedAt } from './oom.mjs';
import { resolveOnSessionKillPolicy } from '../kill/policy.mjs';
import { describeObservedHostDisk } from './host-disk.mjs';
import { detectDeliberateSolveStop } from '../kill/attribution.mjs';
import { sendRecoveryNotice } from '../recovery-notice.mjs';
import { buildKillRecoveryNotice, attachIntermediateSessionLog, spawnCapture } from '../kill/recovery.mjs';

/**
 * `--attach-logs` as it reaches the bot: a raw CLI argument array recorded on
 * the tracked session (see lib/telegram/isolation.mjs `args`).
 *
 * @param {string[]|null} args
 * @returns {boolean}
 */
export function argsIncludeAttachLogs(args) {
  if (!Array.isArray(args)) return false;
  let enabled = false;
  for (const [index, raw] of args.entries()) {
    const flag = String(raw).trim();
    if (flag === '--no-attach-logs') enabled = false;
    if (flag === '--attach-logs') enabled = args[index + 1] !== 'false';
    if (flag.startsWith('--attach-logs=')) enabled = flag === '--attach-logs=true';
  }
  return enabled;
}

/** Turn a recorded CLI argument array into a minimal argv-like object. */
export function argvFromSessionArgs(args) {
  const argv = {};
  if (!Array.isArray(args)) return argv;
  for (let i = 0; i < args.length; i++) {
    const raw = String(args[i] || '');
    if (!raw.startsWith('--')) continue;
    const eq = raw.indexOf('=');
    if (eq > -1) {
      argv[raw.slice(2, eq)] = raw.slice(eq + 1);
      continue;
    }
    const next = args[i + 1];
    if (next !== undefined && !String(next).startsWith('--')) {
      argv[raw.slice(2)] = String(next);
      i++;
    } else {
      argv[raw.slice(2)] = true;
    }
  }
  return argv;
}

/**
 * The pull request a session was started on (`solve <pull request URL>`), or null.
 * Such a session has no *linked* pull request to look up.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2301
 * @see https://github.com/link-assistant/hive-mind/issues/2498
 */
export function startedPullRequestUrl(sessionInfo) {
  const started = sessionInfo?.urlContext;
  return started?.type === 'pull' && started.owner && started.repo && started.number ? `https://github.com/${started.owner}/${started.repo}/pull/${started.number}` : null;
}

/**
 * Whether the session carries container OOM evidence: the event the monitor
 * remembered while it ran, or the (sticky) flag in the final status.
 *
 * @param {Object} options
 * @param {Object} [options.sessionInfo]
 * @param {Object|null} [options.statusResult]
 * @returns {boolean}
 */
export function hasContainerOomEvidence({ sessionInfo = null, statusResult = null } = {}) {
  return Boolean(getOomEventObservedAt(sessionInfo)) || hasCgroupOom(statusResult);
}

function terminalTiming(statusResult, detectedAtMs) {
  const raw = statusResult?.endTimeSource === END_TIME_SOURCE_OBSERVED_AT ? statusResult?.finishedAt : (statusResult?.endTime ?? statusResult?.finishedAt);
  const ended = typeof raw === 'number' ? new Date(raw).getTime() : Date.parse(raw);
  const endedAt = Number.isFinite(ended) ? new Date(ended).toISOString() : null;
  const detectionDelayMs = endedAt && detectedAtMs >= ended ? detectedAtMs - ended : null;
  return { detectedAtMs, detectedAt: new Date(detectedAtMs).toISOString(), endedAt, detectionDelayMs };
}

// Keep the first terminal probe across slow diagnostics, delivery retries and
// restarts. An in-place Docker resume may reuse both the name and UUID.
export function recordTerminalObservation(info, statusResult, now) {
  const identity = JSON.stringify([info.sessionId, statusResult?.uuid || info.executionUuid, info.launchAttempt, info.startTime]);
  const previous = info.terminalObservation;
  const same = previous?.identity === identity && Number.isSafeInteger(previous.detectedAtMs);
  let timing = terminalTiming(statusResult, same ? previous.detectedAtMs : now);
  if (same && !timing.endedAt && previous.endedAt) return previous;
  if (same && previous.endedAt && previous.endedAt !== timing.endedAt) timing = terminalTiming(statusResult, now);
  info.terminalObservation = { identity, ...timing, ...(same && previous.finalizationNotice && { finalizationNotice: true }), ...(same && Number.isInteger(previous.exitCode) && { exitCode: previous.exitCode }) };
  return info.terminalObservation;
}

/**
 * Build the kill/recovery sections for a completed session.
 *
 * Never throws: a failed diagnosis must never block a completion notification.
 *
 * @param {Object} options
 * @param {string} options.sessionName
 * @param {Object} options.sessionInfo
 * @param {Object|null} [options.statusResult]
 * @param {number|null} [options.exitCode]
 * @param {string|null} [options.status]
 * @param {{merged: boolean, mergedAt: string|null}|null} [options.pullRequestState] - Issue #2498: a merged pull request ends the work
 * @param {boolean} [options.verbose]
 * @param {Function} [options.readFile]
 * @param {Object} [options.env]
 * @returns {Promise<{sections: string[], diagnosis: Object|null, killed: boolean, recovered: boolean, oomEventOnly: boolean, deliberateStop: Object|null, policy: string|null, observedAt: string|null, skippedReason: string|null}>}
 */
export async function buildKillCompletionSections({ detectedAtMs = Date.now(), sessionName, sessionInfo, statusResult = null, exitCode = null, status = null, pullRequestState = null, verbose = false, readFile = fs.readFile, env = process.env } = {}) {
  const empty = { sections: [], diagnosis: null, killed: false, survived: false, recovered: false, oomEventOnly: false, deliberateStop: null, policy: null, observedAt: null, skippedReason: null };
  try {
    const timing = terminalTiming(statusResult, detectedAtMs);
    const timestamps = [timing.endedAt && 'Exited at: ' + timing.endedAt, 'Detected at: ' + timing.detectedAt + (timing.detectionDelayMs === null ? '' : ' (delay ' + timing.detectionDelayMs + ' ms)')].filter(Boolean);
    const outcome = classifySessionOutcome({ exitCode, status });
    const observedAt = getOomEventObservedAt(sessionInfo);
    const infrastructure = infrastructureCause(statusResult);
    const killed = outcome.killed === true || Boolean(infrastructure);
    const stop = sessionInfo?.stopRequestedByUser === true || stoppedAttempt(statusResult);
    const event = hasContainerOomEvidence({ sessionInfo, statusResult });
    const survived = !stop && !outcome.failed && event;
    const oomEventOnly = !stop && outcome.failed && !killed && event;
    if (!stop && !killed && !survived && !oomEventOnly) return empty;
    // Issue #2498 (package-registry-manager#31): the session auto-merged its
    // pull request and exited 0, yet the sticky OOM flag produced "Working
    // session recovered from out of memory" after the merge. A merged pull
    // request means the work is fully done: nothing is recovered and no kill,
    // recovery or OOM notice is shown on either surface.
    if (pullRequestState?.merged === true || Boolean(pullRequestState?.mergedAt)) {
      if (verbose) console.log(`[VERBOSE] Session ${sessionName}: pull request merged at ${pullRequestState.mergedAt || 'unknown time'}; skipping kill/OOM reporting and recovery (exit=${exitCode}, killed=${killed}, oomEventObservedAt=${observedAt || 'none'})`);
      return { ...empty, observedAt, skippedReason: 'pull-request-merged' };
    }

    const locale = sessionInfo?.locale || null;
    const logPath = statusResult?.logPath || sessionInfo?.logPath || null;
    const minByteOffset = sessionLogStartBytes(sessionInfo);
    let childInterrupted = false;
    const attribution = {
      readFile: readFile === fs.readFile ? null : readFile,
      verbose,
      minByteOffset,
      attempt: { startTime: sessionInfo?.startTime, endTime: timing.endedAt, solveDecision: sessionInfo?.solveDecision },
      onChild: child => {
        childInterrupted = child?.code === 137;
      },
    };
    if (infrastructure && !stop) {
      const host = statusResult.hostInterruption;
      const summary = host ? (infrastructure === 'host-reset' ? 'Host hard reset (no shutdown recorded)' : 'Host rebooted') + '. Monitoring resumed for ' + host.count + ' running task' + (host.count === 1 ? '' : 's') + '. Last heartbeat at ' + sessionInfo.hostHeartbeat.at + '.' : 'Killed by Docker daemon restart.' + (statusResult.exitEvidence?.daemonRestartSource === 'api' ? ' Docker reported multiple containers ending together.' : '');
      const evidence = [];
      if (host?.survivedVictim) evidence.push('Earlier OOM kill of ' + host.survivedVictim.task + ' at ' + host.survivedVictim.at + ', survived.');
      else if (event) evidence.push(observedAt && Date.parse(observedAt) < Date.parse(sessionInfo.hostHeartbeat?.at) ? 'Earlier container OOM observed at ' + observedAt + ', survived.' : 'A container OOM was recorded during this attempt. The victim is unknown.');
      const policy = resolveOnSessionKillPolicy({ argv: argvFromSessionArgs(sessionInfo?.args), env, sessionInfo, verbose });
      const deliberateStop = await detectDeliberateSolveStop(logPath, attribution);
      return { ...empty, diagnosis: { cause: infrastructure, summary, evidence }, infrastructure, killed, policy, deliberateStop, ...timing, sections: [summary, ...timestamps, ...evidence] };
    }
    const { section, diagnosis } = await buildKillDiagnosticsSection(logPath, {
      verbose,
      readFile,
      minByteOffset,
      oomKilled: statusResult?.oomKilled === true,
      mainOom: hasMainOom(statusResult),
      exitCode,
      stopRequestedByUser: stop,
      locale,
      // start-command 0.33.0 scans the log tail for fatal markers when the
      // command exits and reports what it found (link-foundation/start#164,
      // #165 — both filed from this issue). Pass it through: `$` saw the exit
      // live, so it can carry evidence our bounded re-read of a huge log may
      // have missed. Absent on an older `$`, which is why the local scan stays.
      reportedMemoryExhausted: statusResult?.memoryExhausted ?? null,
      reportedMemoryExhaustedReason: statusResult?.memoryExhaustedReason ?? null,
      reportedExitReason: statusResult?.exitReason ?? null,
      reportedCgroupMemory: statusResult?.cgroupMemory ?? null,
      // Issue #2303: the lowest host disk reading taken while the session ran,
      // and why its reported exit 0 was not trusted.
      observedDisk: describeObservedHostDisk(sessionInfo),
      unobservedExit: statusResult?.unobservedExit ?? null,
      statusQueryFailure: statusResult?.statusQueryFailure ?? null,
    });

    const argv = argvFromSessionArgs(sessionInfo?.args);
    const policy = resolveOnSessionKillPolicy({ argv, env, sessionInfo, verbose });

    // Issue #2408: an OOM event earlier in the run does not make every later
    // failure an OOM casualty — solve may have stopped on purpose. A SIGKILL
    // after that verdict (e.g. while the final log upload runs) ends a run that
    // was already over, so a kill is checked too.
    const deliberateStop = !stop && (oomEventOnly || killed) ? await detectDeliberateSolveStop(logPath, attribution) : null;

    const sections = [];
    if (survived) {
      if (diagnosis) diagnosis.summary = 'Earlier container OOM event. The work session completed.';
      // The session outlived the event — this is the warning the issue asks for.
      sections.push(formatKillRecoverySection({ cause: KILL_CAUSE_OUT_OF_MEMORY, observedAt, locale }));
    }
    if (!survived) sections.push(...timestamps);
    if (!survived && observedAt) sections.push(`Earlier container OOM event first observed by the bot at ${observedAt}.`);
    if (oomEventOnly) sections.push(`⚠️ The container recorded an OOM event. The victim is unknown. The solver wrapper later reported exit code ${exitCode}.`);
    if (deliberateStop && killed) sections.push(`ℹ️ solve had already stopped on its own ("${deliberateStop.line}") before the process was killed, so it is not restarted automatically.`);
    else if (deliberateStop) sections.push(`ℹ️ The work did not fail because of it: solve stopped on its own ("${deliberateStop.line}"), so it is not restarted automatically.`);
    // Issue #2498: the diagnostics must not then call the OOM event the "Cause".
    if (section) sections.push(survived || (deliberateStop && oomEventOnly) ? formatKillDiagnosticsSection(diagnosis, { locale, survived, notTheCause: true }) : section);

    if (verbose) {
      console.log(`[VERBOSE] Session ${sessionName} kill reporting: killed=${killed} survived=${survived} oomEventOnly=${oomEventOnly} deliberateStop=${deliberateStop?.reason || 'none'} cause=${diagnosis?.cause || 'n/a'} policy=${policy}`);
    }
    return { sections: sections.filter(Boolean), diagnosis, ...timing, childInterrupted, killed, survived, recovered: false, stopped: stop || diagnosis?.stoppedByOperator, oomEventOnly, deliberateStop, policy, observedAt };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] Could not build kill sections for ${sessionName}: ${error?.message || error}`);
    }
    return empty;
  }
}

/**
 * Default log uploader: `attachLogToGitHub` with the dependencies the bot does
 * not otherwise carry (`$`, `log`, `sanitizeLogContent`). Imported lazily so the
 * monitor keeps starting on machines where the heavy GitHub helpers are unused.
 *
 * @param {Object} options - attachLogToGitHub options
 * @returns {Promise<boolean>}
 */
export function defaultAttachLog(options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../../../recovery/attach-log.mjs', import.meta.url), { workerData: options });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => resolve(false));
  });
}

export async function uploadSessionLog(options) {
  if (typeof globalThis.use === 'undefined') {
    const { ensureUseM } = await import('../../runtime/modules/use-m-bootstrap.mjs');
    await ensureUseM();
  }
  const [{ attachLogToGitHub }, { sanitizeLogContent }] = await Promise.all([import('../../github/index.mjs'), import('../../logging/sanitize/token-sanitization.mjs')]);
  const { $ } = await globalThis.use('command-stream');
  return attachLogToGitHub({
    $,
    log: async message => console.log(message),
    sanitizeLogContent,
    ...options,
  });
}

/**
 * Post the same kill/recovery report to the pull request, so a reader of the PR
 * is never left believing an unattended session simply carried on.
 *
 * The intermediate working-session log is uploaded only when `--attach-logs` is
 * enabled, exactly as the issue requires.
 *
 * @param {Object} options
 * @returns {Promise<{posted: boolean, url: string|null, skipped: string|null, logUploaded: boolean}>}
 */
export async function announceKillOnPullRequest({ pullRequestUrl, sessionName, sessionInfo, diagnosis, exitCode = null, observedAt = null, detectedAt = null, endedAt = null, detectionDelayMs = null, policy = null, recovered = false, oomEventOnly = false, deliberateStop = null, resumed = false, recoverySessionId = null, attempt = null, maxAttempts = null, resumeCommand = null, persist = () => {}, runCommand = spawnCapture, attachLog = defaultAttachLog, attemptLog = undefined, attachOptions = {}, verbose = false } = {}) {
  const skip = reason => ({ posted: false, url: null, skipped: reason, logUploaded: false });
  // Issue #2301: a session started on a pull request URL has no *linked* pull
  // request to look up — the pull request is the one it was started on.
  pullRequestUrl = pullRequestUrl || startedPullRequestUrl(sessionInfo);
  if (!pullRequestUrl) return skip('no-pull-request');
  if (typeof runCommand !== 'function') return skip('no-command-runner');

  const attachLogs = argsIncludeAttachLogs(sessionInfo?.args);
  // An explicit null means the monitor could not freeze a range before
  // launch. Never substitute a successor's live log in that case.
  const logPath = attemptLog === undefined ? sessionInfo?.logPath : attemptLog?.path;
  const range = attemptLog === undefined && attachLogs && !recovered ? await captureAttemptLog(logPath, attachmentStartBytes(sessionInfo)) : attemptLog;
  const cause = oomEventOnly ? 'earlier container OOM (victim unknown)' : diagnosis?.cause === KILL_CAUSE_OUT_OF_MEMORY ? 'out of memory (OOM)' : diagnosis?.summary || 'working session killed';
  const outcome = resumed ? '⚠️' : '❌';
  const action = resumed ? 'restarted' + (attempt ? ' (recovery ' + attempt + '/' + maxAttempts + ')' : '') : 'stopped';

  // Issue #2498: a session that completed (`recovered`) already published its
  // own final log under `--attach-logs`; a second copy titled "killed session"
  // duplicated it and called a finished run killed.
  const upload = await attachIntermediateSessionLog({
    attachLogs,
    completed: recovered,
    logPath,
    pullRequestUrl,
    attachLog: typeof attachLog === 'function' ? options => uploadAttemptLog(range, options, attachLog) : null,
    attachOptions: { ...attachOptions, monitoringContinues: resumed, ...(sessionInfo?.memoryReports?.length ? { memoryAttachment: true } : {}) },
    customTitle: diagnosis?.stoppedByOperator ? '📎 Working-session log (stopped by operator)' : `${outcome} ${SOLUTION_DRAFT_LOG_MARKER} — ${cause}, exit ${exitCode ?? 'unknown'}, ${action}`,
    verbose,
  });

  // The editable lifecycle already carries the diagnosis. Never publish a
  // second, stale "launching" comment after a slow log upload.
  if (resumed && sessionInfo?.recoveryLifecycle?.commentUrl) return { posted: true, url: sessionInfo.recoveryLifecycle.commentUrl, logUploaded: upload.uploaded };
  if (sessionInfo?.memoryReports?.length && !['host-reboot', 'host-reset', 'daemon-restart'].includes(diagnosis?.cause)) {
    const record = sessionInfo.memoryReports.at(-1);
    return { posted: Boolean(record.warningUrl), url: null, logUploaded: upload.uploaded, links: upload.links };
  }
  const body = buildKillRecoveryNotice({
    diagnosis,
    exitCode,
    sessionName,
    observedAt,
    policy,
    survived: recovered,
    endedAt: !recovered ? endedAt : null,
    detectionDelayMs,
    detectedAt: !recovered ? detectedAt : null,
    oomEventOnly,
    deliberateStop,
    resumed,
    recoverySessionId,
    attempt,
    maxAttempts,
    resumeCommand,
    attachLogs,
    logAttached: upload.uploaded,
  });

  const state = { kind: 'terminal', attempt: attempt ?? sessionInfo?.killRecoveryAttempts ?? 0 };
  const posted = await sendRecoveryNotice(sessionInfo || {}, { state, target: pullRequestUrl, body, persist, runCommand, verbose });
  return { posted, url: state.commentUrl || null, skipped: posted ? null : 'unconfirmed-notice', logUploaded: upload.uploaded };
}

export { KILL_CAUSE_FORCED_KILL, KILL_CAUSE_OUT_OF_MEMORY };
