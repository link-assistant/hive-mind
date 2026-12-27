import { startMemoryTrace, finishMemoryTrace } from './memory-trace.mjs';
import { remainingDelivery, reconcileDeliveries } from './delivery.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
import { observeMemory, publishMemoryReports } from '../memory-report.mjs';
import { shouldRefreshDockerFilesystemSize } from './filesystem.mjs';
export { DOCKER_FILESYSTEM_REFRESH_INTERVAL_MS, shouldRefreshDockerFilesystemSize } from './filesystem.mjs';
import { hasMainOom } from '../../../recovery/oom.mjs';
import { observeWork, boundedProbe } from '../../runtime/probe-deadline.mjs';
import { cloudItems } from '../../git-hosting/hosts.mjs';
/**
 * Session monitoring for Telegram bot
 *
 * Tracks active sessions (screen-based or isolation-based) and sends
 * notifications when they complete.
 *
 * Two tracking modes:
 * 1. Screen mode (default): Uses `screen -ls` to detect session completion
 * 2. Isolation mode: Uses `$ --status <uuid>` from start-command CLI for reliable tracking
 *
 * Session state is stored in-memory and, since issue #1927, mirrored to a
 * durable on-disk store so a bot restart can reload and resume monitoring of
 * detached sessions that were still running when the previous process died. The
 * `$` CLI (start-command) is accessed purely via its CLI interface, not as a
 * library dependency.
 *
 * @see https://github.com/link-foundation/start
 * @see https://github.com/link-assistant/hive-mind/issues/380
 * @see https://github.com/link-assistant/hive-mind/issues/1927
 */
import { sessionLogStartBytes } from '../recovery-footer.mjs';
import { reportRecoveryLifecycle, recoveryLifecycleCallback } from '../recovery-lifecycle.mjs';
import { afterOom } from '../../docker/task-memory.mjs';
import { reportFixProgress } from '../../cli/fix/progress.mjs'; // Issue #3326: show /fix's "waiting for CI/CD" phase.
import { reportSolveProgress } from '../../cli/solve/progress.mjs'; // Issue #4091: show /solve's watch phase.
import { getSessionIssueContext, reportLivePullRequestLink } from '../live-pr-link.mjs'; // Issue #3469: PR link while running.
import { getIsolationSessionState as getIsolationSessionStateImpl } from './isolation-state.mjs';
// Issue #2303: a docker exit docker never observed is a kill, and the host disk is sampled while the session runs.
import { reclassifyUnobservedDockerExit } from './unobserved-exit.mjs';
import { observeHostDiskForSession } from './host-disk.mjs';
import { exec as execCallback } from 'child_process';
import fs from 'fs/promises';
import { promisify } from 'util';
import { formatSessionCompletionMessage, getSessionCompletionExitCode, classifySessionOutcome } from '../../logging/work-session-formatting.mjs';
import { notifySubscribers, getSubscriberCount } from '../../telegram/subscribers.mjs';
import { safeSendMessage, safeEditMessageText } from '../../telegram/messages/telegram-safe-reply.mjs';
import { buildResumeCommand, formatResumeSection } from '../resume.mjs';
import { readLogMarkerLines, readLogTextBounded, scanLogTextChunks } from '../../logging/bounded-read.mjs';
import { reconcileStop } from '../stop-outcome.mjs';
import { resolvePullRequestState, resolveFailedSessionPullRequestState } from '../../github/pulls/pr-state.mjs';
import { buildCiStopExtraSection } from '../../telegram/ci-stop-telegram.mjs'; // Issue #4258: replay CI stops (Actions disabled, approval).
import { sessionStartMs } from './stale-executing.mjs';
// Issue #2134: kill-cause diagnostics + the matching pull-request notice.
import { captureAttemptLog } from '../../../recovery/attempt-log.mjs';
import { argsIncludeAttachLogs, buildKillCompletionSections, announceKillOnPullRequest, hasContainerOomEvidence, startedPullRequestUrl } from './kill-sections.mjs';
import { runKillRecoveryForCompletion } from '../kill/resume.mjs';
import { isDiskRefusedRecovery } from '../kill/resume.disk-retry.mjs';
import { detectFailedInPlaceStart } from '../kill/resume.start-failure.mjs';
import { createSessionPullRequestUrlScanner, lookupSessionPullRequestUrl } from '../../github/pulls/session-own-pr.mjs';
// Issue #2189: the handled latch + the memoized last-tool-session-id read that keep a completed session from replaying its whole completion pipeline on every poll.
import { isCompletionHandled, markCompletionHandled, resolveCachedLastToolSessionId } from '../completion-state.mjs';
import { scheduleMonitor } from './stop-watch.mjs';
import { createSessionPauseControls, isSessionPaused } from '../pause.mjs';
import { reportDockerPause } from '../../telegram/task-pause-display.mjs';
import { createSessionRegistryQueries } from './queries.mjs';
// Issue #3209: a session is not finished before its execution was observed once.
import { hasUnknownExitLatch, reconcileLaunchObservation, releaseCompletionLatch } from './launch-state.mjs';
import { getNonIsolationSessionProgress, readScreenExitMarker, removeScreenExitMarker, NON_ISOLATION_SESSION_TIMEOUT_MS, NON_ISOLATION_MARKED_SESSION_TIMEOUT_MS } from '../../cli/start-screen-exit-marker.mjs';
import { enforceContainerDiskLimitForSession as enforceContainerDiskLimit, formatContainerResourceLimitExceededSection } from '../../docker/container-resource-monitor.mjs';
import { runDockerCpuPenaltyPass, formatDockerCpuPenaltySection } from '../../docker/cpu-penalty.mjs';
import { applyDockerTaskContainerCompletionAction, buildDockerTaskContainerCompletionAction, retainStoppedDockerTask } from './docker-completion.mjs';
import { finishCodexTask } from '../../../codex-state/forks.mjs';
import { settleRemovedForks, writerMayBeAlive } from '../../docker/isolation/failed-launch-cleanup.mjs';
import { prepareCodexForkCompletionCleanup } from './codex-sqlite-cleanup.mjs';
export { applyDockerTaskContainerCompletionAction, buildDockerTaskContainerCompletionAction, DEFAULT_DOCKER_TASK_CONTAINER_KEEP_POLICY, DOCKER_TASK_CONTAINER_KEEP_POLICIES, resolveDockerTaskContainerKeepPolicy } from './docker-completion.mjs';
export { formatSessionCompletionMessage, getSessionCompletionExitCode } from '../../logging/work-session-formatting.mjs';
export { DOCKER_TERMINAL_FOOTER_GRACE_MS } from './docker-terminal.mjs';
export { STALE_EXECUTING_MIN_AGE_MS, DOCKER_BACKEND_GONE_GRACE_MS } from './stale-executing.mjs';
const exec = promisify(execCallback);
// Lazy import for isolation runner (only when needed)
let _isolationRunner = null;
async function getIsolationRunner() {
  if (!_isolationRunner) {
    _isolationRunner = await import('../../docker/isolation/index.mjs');
  }
  return _isolationRunner;
}
// In-memory session store
const activeSessions = new Map();
// Issue #2408: sessions whose monitor pass is running right now (see monitorSessions).
const sessionsInFlight = new Set();
const dockerControlsInFlight = new Set();
// Issue #2801: the CPU penalty pass of the previous tick, while it still runs.
let cpuPenaltyPassInFlight = null;
// Issue #1927: optional durable mirror of the in-memory registry. When set (by the bot at startup via setSessionStore), every track/complete is persisted so a restart can reload and keep monitoring detached sessions. Left null in unit tests and one-off CLI paths, where in-memory tracking is sufficient.
let sessionStore = null;
let sessionLogger = null;
/**
 * Attach a durable session store (see lib/sessions/store.mjs) so tracked sessions
 * survive a bot restart. Passing null disconnects the store (used by tests).
 * @param {object|null} store
 */
export function setSessionStore(store) {
  sessionStore = store || null;
  nextDeliveryCheck = 0;
}
/**
 * Attach a structured logger (see lib/telegram/state/logger.mjs) so session lifecycle
 * transitions are recorded with timestamps. Optional; console is used otherwise.
 * @param {object|null} logger
 */
export function setSessionLogger(logger) {
  sessionLogger = logger || null;
}
function logEvent(type, data) {
  if (sessionLogger && typeof sessionLogger.event === 'function') {
    sessionLogger.event(type, data);
  }
}
export function resetSessionMonitorForTests() {
  activeSessions.clear();
  sessionsInFlight.clear();
  dockerControlsInFlight.clear();
  cpuPenaltyPassInFlight = null;
  sessionStore = null;
  sessionLogger = null;
}
/**
 * Inject a stub isolation runner so tests can drive getIsolationSessionState
 * without spawning real `$ --status` / docker probes. Pass `null` to restore the
 * lazy real import on the next call. See issue #1939.
 */
export function __setIsolationRunnerForTests(runner) {
  _isolationRunner = runner;
}
/**
 * Test-only accessor for getIsolationSessionState (otherwise module-private).
 * Used by tests/test-issue-1939-docker-isolation.mjs to verify that an ambiguous
 * docker terminal status falls through to the live container cross-check.
 */
export function getIsolationSessionStateForTests(sessionName, sessionInfo, options = {}) {
  return getIsolationSessionState(sessionName, sessionInfo, options);
}
// Issue #1586: plain start-screen sessions expire after a timeout because `exec bash` keeps the screen alive.
// Issue #3215: the timeouts live next to the exit status file they depend on.
export { NON_ISOLATION_SESSION_TIMEOUT_MS, NON_ISOLATION_MARKED_SESSION_TIMEOUT_MS };
/**
 * Check if a screen session exists
 * @param {string} sessionName - Name of the screen session to check
 * @returns {Promise<boolean>} True if session exists, false otherwise
 */
export async function checkScreenSessionExists(sessionName) {
  try {
    const { stdout } = await exec('screen -ls');
    return stdout.includes(sessionName);
  } catch {
    // screen -ls returns exit code 1 when no sessions exist
    return false;
  }
}
/**
 * Track a new session for completion monitoring
 *
 * @param {string} sessionName - Name of the screen session or isolation session UUID
 * @param {Object} sessionInfo - Session metadata
 * @param {number} sessionInfo.chatId - Telegram chat ID to notify
 * @param {number} [sessionInfo.messageId] - Telegram message ID to update on completion
 * @param {Date} sessionInfo.startTime - When the session started
 * @param {string} sessionInfo.url - GitHub URL being processed
 * @param {string} sessionInfo.command - Command type (solve/hive)
 * @param {string} [sessionInfo.isolationBackend] - Isolation backend if using isolation mode
 * @param {string} [sessionInfo.sessionId] - UUID for isolation-based sessions
 * @param {boolean} verbose - Whether to log verbose output
 */
export function trackSession(sessionName, sessionInfo, verbose = false) {
  if (activeSessions.get(sessionName) === sessionInfo) return;
  activeSessions.set(sessionName, sessionInfo);
  if (sessionInfo.stopPending && !sessionInfo.launchPending) {
    setImmediate(() => {
      if (activeSessions.get(sessionName) === sessionInfo && sessionInfo.stopPending) void stopTrackedDockerSession(sessionName, sessionInfo.stopPending);
    });
  }
  const mode = sessionInfo.isolationBackend ? `isolation:${sessionInfo.isolationBackend}` : 'screen';
  if (verbose) {
    console.log(`[VERBOSE] Session ${sessionName} tracked in memory (mode: ${mode})`);
  }
  // Issue #1927: mirror to the durable store so a restart can resume monitoring. Only isolation-backed sessions are persisted — they are the ones tracked in `$` (start-command) with a reliable status record (requirement #2). Plain screen sessions are timeout-based best-effort; resuming them after a restart could fabricate a "finished" message with no real exit code, so they stay in-memory only.
  if (sessionStore && isPersistableSession(sessionInfo)) {
    try {
      sessionStore.persist(sessionName, sessionInfo);
    } catch (error) {
      console.error(`[session-monitor] Could not persist session ${sessionName}: ${error.message}`);
    }
  }
  logEvent('session_tracked', {
    sessionName,
    mode,
    url: sessionInfo.url || null,
    command: sessionInfo.command || null,
    sessionId: sessionInfo.sessionId || null,
    // Issue #2154: `$ --list` prints start-command's execution UUID, not the
    // session name. Logging both is what makes the two views joinable.
    executionUuid: sessionInfo.executionUuid || null,
    startTime: sessionInfo.startTime instanceof Date ? sessionInfo.startTime.toISOString() : sessionInfo.startTime || null,
  });
}
/**
 * Whether a session should be mirrored to the durable store. Only isolation
 * sessions with a start-command UUID qualify (see trackSession rationale).
 * @param {object} sessionInfo
 * @returns {boolean}
 */
function isPersistableSession(sessionInfo) {
  return Boolean(sessionInfo?.isolationBackend && sessionInfo?.sessionId);
}
function persistSessionSnapshot(sessionName, sessionInfo) {
  if (!sessionStore || activeSessions.get(sessionName) !== sessionInfo || !isPersistableSession(sessionInfo)) return;
  try {
    return sessionStore.persist(sessionName, sessionInfo, { confirm: true });
  } catch (error) {
    logEvent('session_persistence_failed', { sessionName, diagnosis: diagnoseFailure('Session snapshot', error) });
    return false;
  }
}
/**
 * Look up the in-memory record for a session id (UUID for isolation sessions
 * or the screen session name for non-isolation sessions). Returns null when no
 * record exists — for example, after a process restart or for sessions that
 * were never tracked through the Telegram bot. Used by `/log` to discover the
 * originating chat id and the GitHub URL associated with a session.
 *
 * @param {string} sessionName
 * @returns {Object|null}
 */
export function getTrackedSessionInfo(sessionName) {
  if (!sessionName) return null;
  return activeSessions.get(sessionName) || findTrackedSessionByIdentifier(sessionName)?.sessionInfo || null;
}
/**
 * Issue #2052: record that an operator explicitly requested a session stop
 * (e.g. Telegram `/stop <uuid>`). The subsequent SIGTERM/SIGKILL exit (143/137,
 * delivered by `docker stop`) is then reported as "🛑 Stopped by user" instead
 * of the misleading "out of memory or forced kill (SIGKILL)". Matches by
 * tracking key OR by the isolation `sessionId` UUID (which is how `/stop`
 * addresses sessions).
 * @param {string} sessionId - UUID or session name of the session being stopped
 * @param {{requestedBy?: string|null, verbose?: boolean}} [opts]
 * @returns {boolean} True when a tracked session was marked.
 */
export function markSessionStopRequested(sessionId, { requestedBy = null, verbose = false } = {}) {
  if (!sessionId) return false;
  // Issue #2408: a kill recovery is tracked under a new name, while the chat
  // keeps showing the root session (#2301) — match the whole recovery chain.
  const tracked = Array.from(activeSessions.values());
  const target = activeSessions.get(sessionId) || tracked.find(info => info?.sessionId === sessionId) || tracked.find(info => [info?.executionUuid, info?.rootSessionName, info?.killRecoveryOfSession].includes(sessionId)) || null;
  if (!target) {
    if (verbose) console.log(`[VERBOSE] markSessionStopRequested: no tracked session found for ${sessionId}`);
    return false;
  }
  target.stopDeliveredAt = new Date().toISOString();
  target.stopRequestedByUser = true;
  if (requestedBy) target.stopRequestedBy = requestedBy;
  const key = target.sessionId || sessionId;
  persistSessionSnapshot(key, target);
  if (verbose) console.log(`[VERBOSE] markSessionStopRequested: ${sessionId} marked stopped by user${requestedBy ? ` (${requestedBy})` : ''}`);
  logEvent('session_stop_requested', { sessionName: key, sessionId, requestedBy: requestedBy || null });
  return true;
}
/**
 * Stop tracking a session that was registered optimistically but never actually
 * started (e.g. the start-command launch failed). Removes it from the in-memory
 * map and the durable store without emitting a `session_completed` audit event —
 * the session never ran, so it has no exit code to record (issue #1946).
 *
 * Issue #2154: the durable structured log recorded only
 * `session_untracked {"sessionName":…}`. Why the session disappeared a second
 * after it was announced lived on untimestamped console lines, so an incident
 * could not be reconstructed from the timestamped log alone. Callers now pass
 * the reason and it is recorded with the event.
 *
 * @param {string} sessionName - Name/UUID of the session to drop
 * @param {boolean} verbose - Whether to log verbose output
 * @param {object} [details] - Extra context recorded with the `session_untracked` event
 * @param {string} [details.reason] - Why the session was dropped (e.g. the launch error)
 */
export function untrackSession(sessionName, verbose = false, details = {}) {
  if (!sessionName) return;
  const sessionInfo = activeSessions.get(sessionName) || null;
  const existed = activeSessions.delete(sessionName);
  const evidence = { ...(details.executionUuid && { executionUuid: details.executionUuid }), ...(details.startup && { startup: details.startup }), ...(Number.isInteger(details.exitCode) && { exitCode: details.exitCode }) };
  const reason = typeof details?.reason === 'string' && details.reason.trim() ? details.reason.trim() : null;
  if (verbose && existed) {
    console.log(`[VERBOSE] Session ${sessionName} untracked (launch failed before it started)${reason ? `: ${reason}` : ''}`);
  }
  if (sessionStore && isPersistableSession(sessionInfo)) {
    try {
      sessionStore.remove(sessionName, { status: 'launch-failed', exitCode: details.exitCode ?? null, reason, ...evidence });
    } catch (error) {
      console.error(`[session-monitor] Could not remove untracked session ${sessionName}: ${error.message}`);
    }
  }
  logEvent('session_untracked', {
    ...evidence,
    sessionName,
    reason,
    url: sessionInfo?.url || null,
    command: sessionInfo?.command || null,
    tool: sessionInfo?.tool || null,
    isolationBackend: sessionInfo?.isolationBackend || null,
  });
}
/**
 * Get the number of active sessions being tracked
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {number} Number of active sessions
 */
export function getActiveSessionCount(verbose = false) {
  const count = [...activeSessions.values()].filter(info => info.explicitResumePending || (!isSessionPaused(info) && !info.retainedForResume)).length;
  if (verbose) console.log(`[VERBOSE] Active sessions: ${count}`);
  return count;
}
/**
 * Get all active sessions
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Array<{sessionName: string, sessionInfo: Object}>} Array of active sessions
 */
function getActiveSessions(verbose = false) {
  const sessions = [];
  for (const [sessionName, sessionInfo] of activeSessions.entries()) {
    sessions.push({ sessionName, sessionInfo });
  }
  if (verbose) {
    console.log(`[VERBOSE] Retrieved ${sessions.length} active session(s)`);
  }
  return sessions;
}
/**
 * Remove a session from tracking
 * @param {string} sessionName - Name of the session to remove
 * @param {boolean} verbose - Whether to log verbose output
 */
// Issue #3209: an unknown exit code is recorded as unknown, never as 0.
function completionExitForAudit(exitCode) {
  return exitCode ?? null;
}
// Issue #2823: callbacks told when a tracked session ends, so the solve queue
// can tell a finished task from one that is merely launched.
const sessionCompletionListeners = new Set();
/**
 * Register a callback invoked whenever a tracked session completes.
 *
 * The listener receives `{ sessionName, exitCode, status, url, tool, command,
 * rootSessionName, killRecoveryOfSession, supersededBy }`. `supersededBy` is the
 * kill-recovery session that continues the work, when one was started; that
 * session reports the real outcome later. Listener errors are logged and never
 * break monitoring.
 *
 * @param {(event: object) => void} listener
 * @returns {() => void} Unsubscribe function.
 */
export function addSessionCompletionListener(listener) {
  if (typeof listener !== 'function') return () => {};
  sessionCompletionListeners.add(listener);
  return () => sessionCompletionListeners.delete(listener);
}
function notifySessionCompletionListeners(event) {
  for (const listener of sessionCompletionListeners) {
    try {
      listener(event);
    } catch (error) {
      console.error(`[session-monitor] Session completion listener failed for ${event.sessionName}: ${error.message}`);
    }
  }
}
function completeSession(sessionName, exitCode = 0, verbose = false, status = null) {
  const sessionInfo = activeSessions.get(sessionName) || null;
  const key = [sessionInfo?.executionUuid, sessionInfo?.launchAttempt, sessionInfo?.completionNotifiedAt].join('/');
  const duplicate = sessionInfo?.completionRecordedFor === key;
  // A retained task already emitted its terminal event at the first
  // completion. Removing that container later is only a storage change.
  if (sessionInfo?.retainedForResume) sessionInfo.completionRecordedFor = key;
  if (!sessionInfo?.retainedForResume) activeSessions.delete(sessionName);
  if (verbose && !sessionInfo?.retainedForResume) {
    console.log(`[VERBOSE] Session ${sessionName} removed from tracking (exit: ${exitCode}${status ? `, status: ${status}` : ''})`);
  }
  if (sessionStore && isPersistableSession(sessionInfo)) {
    try {
      if (sessionInfo.retainedForResume) persistSessionSnapshot(sessionName, sessionInfo);
      else {
        const delivery = remainingDelivery(sessionInfo);
        if (delivery) sessionStore.deliveries?.persist(sessionName, delivery);
        sessionStore.remove(sessionName, { status, exitCode });
      }
    } catch (error) {
      console.error(`[session-monitor] Could not remove persisted session ${sessionName}: ${error.message}`);
    }
  }
  void removeScreenExitMarker(sessionInfo?.exitMarkerPath);
  if (duplicate) return;
  logEvent('session_completed', { sessionName, exitCode: exitCode ?? null, status: status || null });
  notifySessionCompletionListeners({
    sessionName,
    exitCode: exitCode ?? null,
    status: status || null,
    url: sessionInfo?.url || null,
    tool: sessionInfo?.tool || null,
    command: sessionInfo?.command || null,
    rootSessionName: sessionInfo?.rootSessionName || null,
    killRecoveryOfSession: sessionInfo?.killRecoveryOfSession || null,
    ...(sessionInfo?.stopOutcome && { stopOutcome: sessionInfo.stopOutcome }),
    resolvedIssueUrl: sessionInfo?.resolvedIssueUrl,
    resolvedPullRequestUrl: sessionInfo?.resolvedPullRequestUrl,
    supersededBy: sessionInfo?.killRecoverySessionId || null,
  });
}
function isMessageAlreadyUpdatedError(error) {
  const message = String(error?.message || '').toLowerCase();
  return message.includes('message is not modified');
}
function normalizeSessionUrl(url) {
  // Strip the fragment first, then any trailing slashes, so URLs that carry a fragment after a trailing slash (e.g. `.../issues/18/#comment`) normalize to the same value as the bare `.../issues/18`. Doing it in the other order would leave a dangling trailing slash. (Issue #1871.)
  return url.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
}
/** Marker prefix parsed by `parseDiskMarkers` (issue #1945/#1988), used to collect just those lines. */
const DISK_MARKER_LINE_RE = /📊 \[DISK\] /;
export function extractPullRequestUrlFromText(text, { owner = null, repo = null, provider = null } = {}) {
  const links = cloudItems(text).filter(link => link.type === 'pull');
  if (!provider || provider === 'github') {
    for (const [, name, project, number] of String(text || '').matchAll(/https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g)) {
      links.push({ owner: name, repo: project, provider: 'github', canonical: `https://github.com/${name}/${project}/pull/${number}` });
    }
  }
  return links.find(link => (!provider || link.provider === provider) && (!owner || link.owner.toLowerCase() === owner.toLowerCase()) && (!repo || link.repo.toLowerCase() === repo.toLowerCase()))?.canonical ?? null;
}
async function resolvePullRequestUrlFromSessionLog(logPath, ctx, { verbose = false, readFile = fs.readFile, rejectedUrls = null } = {}) {
  if (!logPath) return null;
  try {
    // Issue #2189: this used to be `readFile(logPath, 'utf8')`, run once per
    // monitor tick for a session the bot never marked handled — a 134 MB
    // transcript pulled into the bot's own heap over and over. The chunked scan
    // still covers the whole log, one chunk at a time, and stops at the
    // `PR URL:` line solve prints when it creates or reuses the PR. Issue #2891:
    // that line wins over the first PR the agent merely mentioned.
    const scanner = createSessionPullRequestUrlScanner(ctx, { rejectedUrls });
    const pullRequestUrl = (await scanLogTextChunks(logPath, scanner.onText, { readFile, verbose })) || scanner.result();
    if (pullRequestUrl && verbose) {
      console.log(`[VERBOSE] Found PR ${pullRequestUrl} in completed session log ${logPath}`);
    }
    return pullRequestUrl;
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] Could not inspect session log ${logPath} for PR URL: ${error?.message || error}`);
    }
    return null;
  }
}
/**
 * Issue #1945/#1988: Parse `📊 [DISK]` repository-size checkpoint markers out
 * of the captured solve log, optionally add docker writable-layer sizes, and
 * build the Telegram extraSection. Returns an empty string if there is no
 * repository or docker filesystem data to show.
 */
export async function buildDiskDiagnosticsExtraSection(logPath, { verbose = false, readFile = fs.readFile, isolationBackend = null, containerFilesystemStartBytes = null, containerFilesystemAfterBytes = null } = {}) {
  if (!logPath && !Number.isFinite(containerFilesystemStartBytes) && !Number.isFinite(containerFilesystemAfterBytes)) return '';
  try {
    const diskLib = await import('../../cli/solve/disk-diagnostics.mjs');
    let logText = '';
    if (logPath) {
      try {
        // Issue #2189: `parseDiskMarkers` only ever looks at `📊 [DISK]` lines,
        // so collect those lines instead of the whole transcript. Cost is one
        // chunk plus a few kilobytes of markers, whatever the log's size.
        logText = await readLogMarkerLines(logPath, DISK_MARKER_LINE_RE, { readFile, verbose });
      } catch (readError) {
        if (verbose) {
          console.log(`[VERBOSE] Could not read session log ${logPath} for disk diagnostics: ${readError?.message || readError}`);
        }
      }
    }
    const parsed = diskLib.parseDiskMarkers(logText);
    if (!parsed.afterClone && !parsed.afterAgent && !Number.isFinite(containerFilesystemStartBytes) && !Number.isFinite(containerFilesystemAfterBytes)) return '';
    return diskLib.formatDiskDiagnosticsBlock(parsed, {
      isolationBackend,
      containerFilesystemStartBytes,
      containerFilesystemAfterBytes,
    });
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] Could not inspect session log ${logPath} for disk diagnostics: ${error?.message || error}`);
    }
    return '';
  }
}
/**
 * Issue #2161/#2267: Replay the subscription/access report from a failed solve
 * into the Telegram completion message. Successful sessions are never scanned:
 * their transcript may quote an older run's provider error.
 */
export async function buildSubscriptionBlockedExtraSection(logPath, { verbose = false, readFile = fs.readFile, locale = null, outcome = null, expectedTool = null } = {}) {
  if (!logPath) return '';
  if (outcome && outcome.failed !== true) return '';
  try {
    let logText = '';
    try {
      // Issue #2189: the blocked report is printed as the run stops, so the
      // bounded head+tail excerpt always contains it; the middle of a multi-
      // gigabyte transcript never has to be resident to find it.
      logText = await readLogTextBounded(logPath, { readFile, verbose });
    } catch (readError) {
      if (verbose) {
        console.log(`[VERBOSE] Could not read session log ${logPath} for subscription block: ${readError?.message || readError}`);
      }
      return '';
    }
    const telegramLib = await import('../../telegram/subscription-block-telegram.mjs');
    const parsed = telegramLib.parseSubscriptionBlockFromLog(logText, { expectedTool });
    if (parsed) return telegramLib.formatSubscriptionBlockedSection(parsed, { locale });
    if (expectedTool && expectedTool.toLowerCase() !== 'codex') return '';
    const { historyGuidance, historyFailure } = await import('../../../codex-state/failure.mjs');
    return historyGuidance(historyFailure(logText));
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] Could not build subscription block section for ${logPath}: ${error?.message || error}`);
    }
    return '';
  }
}

/** Preserve a forum topic when completion text overflows into follow-up messages. */
export function buildSessionNotificationOptions(sessionInfo, verbose = false) {
  const options = { verbose };
  if (sessionInfo?.messageThreadId !== null && sessionInfo?.messageThreadId !== undefined) options.message_thread_id = sessionInfo.messageThreadId;
  return options;
}
async function getDockerContainerFilesystemSizeForSession(sessionName, sessionInfo, { verbose = false, sizeProvider = null } = {}) {
  if (sessionInfo?.isolationBackend !== 'docker') return null;
  const containerName = sessionInfo.containerName || sessionInfo.dockerContainerName || sessionInfo.sessionId || sessionName;
  if (!containerName) return null;
  try {
    if (typeof sizeProvider === 'function') {
      const bytes = await sizeProvider(containerName, { sessionName, sessionInfo, verbose });
      return Number.isFinite(bytes) ? bytes : null;
    }
    const runner = await getIsolationRunner();
    if (typeof runner.getDockerContainerWritableLayerSize !== 'function') return null;
    return await runner.getDockerContainerWritableLayerSize(containerName, verbose);
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] Could not inspect docker filesystem size for ${containerName}: ${error?.message || error}`);
    }
    return null;
  }
}

export { formatContainerResourceLimitExceededSection };
export function enforceContainerDiskLimitForSession(sessionName, sessionInfo, observedBytes, options = {}) {
  return enforceContainerDiskLimit(sessionName, sessionInfo, observedBytes, {
    ...options,
    persistSnapshot: () => persistSessionSnapshot(sessionName, sessionInfo),
  });
}
async function refreshDockerContainerFilesystemSizeForSession(sessionName, sessionInfo, { verbose = false, sizeProvider = null } = {}) {
  const bytes = await boundedProbe('layer size', () => getDockerContainerFilesystemSizeForSession(sessionName, sessionInfo, { verbose, sizeProvider }), AbortSignal.timeout(5500), sessionName).catch(() => null);
  if (activeSessions.get(sessionName) !== sessionInfo) return null;
  if (!Number.isFinite(bytes)) return null;
  sessionInfo.containerFilesystemLastBytes = bytes;
  sessionInfo.containerFilesystemLastObservedAt = new Date().toISOString();
  persistSessionSnapshot(sessionName, sessionInfo);
  return bytes;
}
function getLastKnownDockerContainerFilesystemSize(sessionInfo) {
  return Number.isFinite(sessionInfo?.containerFilesystemLastBytes) ? sessionInfo.containerFilesystemLastBytes : null;
}
function isNonIsolationSessionActive(sessionName, sessionInfo, verbose = false) {
  const progress = getNonIsolationSessionProgress(sessionInfo);
  // Issue #3215: the recorded exit status means the work is done; the monitor
  // still reports it, so the session stays tracked until then.
  if (progress.finished) return false;
  if (progress.expired) {
    if (verbose) {
      console.log(`[VERBOSE] Non-isolation session ${sessionName} expired after ${Math.round(progress.elapsedMs / 1000)}s (timeout: ${progress.timeoutMs / 1000}s), removing from tracking`);
    }
    activeSessions.delete(sessionName);
    return false;
  }
  if (verbose) {
    const remainingSec = Math.round((progress.timeoutMs - progress.elapsedMs) / 1000);
    console.log(`[VERBOSE] Non-isolation session ${sessionName} still within timeout (${remainingSec}s remaining)`);
  }
  return true;
}
async function getIsolationSessionState(sessionName, sessionInfo, options = {}) {
  const persistSnapshot = () => persistSessionSnapshot(sessionName, sessionInfo);
  const rawState = await getIsolationSessionStateImpl(sessionName, sessionInfo, { ...options, runnerProvider: options.runnerProvider || getIsolationRunner, persistSnapshot });
  const state = reclassifyUnobservedDockerExit(sessionName, sessionInfo, rawState, { verbose: options.verbose === true });
  return reconcileLaunchObservation(sessionName, sessionInfo, state, { verbose: options.verbose, persistSnapshot });
}
function stopDeliveryOptions(bot, sessionName, sessionInfo, options, verbose) {
  return {
    lookup: url => resolvePullRequestState(url, options),
    persist: () => persistSessionSnapshot(sessionName, sessionInfo),
    record: stopOutcome => notifySessionCompletionListeners({ sessionName, rootSessionName: sessionInfo.rootSessionName, stopOutcome, reconciled: true }),
    edit: async text => {
      try {
        await safeEditMessageText(bot.telegram, sessionInfo.chatId, sessionInfo.messageId, undefined, text, { locale: sessionInfo.locale, verbose });
      } catch (error) {
        if (!isMessageAlreadyUpdatedError(error)) throw error;
      }
    },
  };
}
let nextDeliveryCheck = 0;
async function deliverPending(bot, options, verbose) {
  if (!sessionStore?.deliveries || options.onlySession || Date.now() < nextDeliveryCheck) return;
  nextDeliveryCheck = Date.now() + 60000;
  const onError = diagnosis => logEvent('session_delivery_failed', { diagnosis });
  try {
    await reconcileDeliveries(sessionStore.deliveries, {
      resolveTarget: info => resolvePullRequestUrlForSession(info, options),
      active: name => activeSessions.has(name),
      stopOptions: (name, info) => stopDeliveryOptions(bot, name, info, options, verbose),
      options: { ...options, verbose },
      onError,
    });
  } catch (error) {
    onError(diagnoseFailure('Pending notification lookup', error));
  }
}
/**
 * Monitor active sessions and send notifications when they complete
 * @param {Object} bot - Telegraf bot instance for sending messages
 * @param {boolean} verbose - Whether to log verbose output
 */
export async function monitorSessions(bot, verbose = false, options = {}) {
  if (!options.onlySession) await settleRemovedForks({ homeDir: options.homeDir, verbose, runnerProvider: () => options.isolationRunner || getIsolationRunner() });
  const sessions = getActiveSessions(verbose).filter(entry => !options.onlySession || entry.sessionName === options.onlySession);
  if (sessions.length === 0) {
    return deliverPending(bot, options, verbose);
  }
  if (verbose) {
    console.log(`[VERBOSE] Checking ${sessions.length} active session(s)...`);
  }
  // Issue #2801: sample CPU usage alongside the completion checks, which can
  // take minutes; a pass that is still running is not started again.
  const cpuPenaltyPass =
    options.cpuPenalty?.enabled && !cpuPenaltyPassInFlight
      ? runCpuPenaltyPass(
          sessions.filter(({ sessionInfo }) => !isSessionPaused(sessionInfo) && !sessionInfo.retainedForResume),
          verbose,
          options
        )
      : null;
  for (const entry of sessions) {
    // Issue #2408: the monitor ticks every 30 s whether or not the previous
    // tick has finished, and a completion (pull request lookup, log upload,
    // recovery launch, Telegram edit) takes minutes. Overlapping ticks used to
    // run the same completion three and six times over: every copy uploaded the
    // log and posted a notice, and the later copies — finding the recovery
    // budget already spent — overwrote "recovering" with "❌ failed".
    if (sessionsInFlight.has(entry.sessionName) || dockerControlsInFlight.has(entry.sessionName)) {
      // Monitor age is reported by the heartbeat. Overlap alone is expected.
      continue;
    }
    sessionsInFlight.add(entry.sessionName);
    const finish = observeWork('monitor', entry.sessionName);
    try {
      await monitorTrackedSession(bot, entry, verbose, options);
    } catch (error) {
      finish('error');
      throw error;
    } finally {
      finish();
      sessionsInFlight.delete(entry.sessionName);
    }
  }
  await cpuPenaltyPass;
  await deliverPending(bot, options, verbose);
}
function runCpuPenaltyPass(sessions, verbose, options) {
  // A session completed while the pass ran must not be written back to the durable snapshot.
  const persist = (sessionName, sessionInfo) => {
    if (activeSessions.get(sessionName) === sessionInfo && !sessionInfo.completionNotifiedAt) persistSessionSnapshot(sessionName, sessionInfo);
  };
  cpuPenaltyPassInFlight = runDockerCpuPenaltyPass(sessions, { ...options.cpuPenaltyDeps, config: options.cpuPenalty, verbose, persist, logEvent })
    .catch(error => console.error(`[docker-cpu-penalty] CPU penalty pass failed: ${error?.message || error}`))
    .finally(() => {
      cpuPenaltyPassInFlight = null;
    });
  return cpuPenaltyPassInFlight;
}
/** One session of {@link monitorSessions}; never runs twice at once for a session. */
async function monitorTrackedSession(bot, { sessionName, sessionInfo }, verbose = false, options = {}) {
  // Issue #2189: a session whose completion notification was already
  // delivered is terminal. Without this latch the monitor re-entered the whole
  // completion pipeline on every poll — re-resolving the linked pull request,
  // re-scanning a 134 MB log, re-walking a 27 GB writable layer and re-sending
  // a notification the user already had — because a late failure in that
  // pipeline (or a bot restart) left the session tracked. Finalize it here,
  // before any status probe, and do none of that work again.
  if (sessionInfo.launchOwned) return;
  if (sessionInfo.explicitResumePending) {
    const runner = options.isolationRunner || (await getIsolationRunner());
    await reconcileInterruptedResume({ sessionName, sessionInfo }, runner, verbose);
    return;
  }
  if (sessionInfo.retainedForResume) {
    if (sessionInfo.stopOutcome) {
      try {
        await reconcileStop(sessionInfo, stopDeliveryOptions(bot, sessionName, sessionInfo, options, verbose));
      } catch (error) {
        if (verbose) console.warn('[session-monitor] Merge reconciliation unconfirmed', error.code || error.name);
      }
    }
    if (sessionInfo.memoryReports?.some(item => item.pending)) await publishMemoryReports(sessionInfo, { ...options, persist: () => persistSessionSnapshot(sessionName, sessionInfo), verbose });
    const runner = options.isolationRunner || (await getIsolationRunner());
    const containerName = sessionInfo.containerName || sessionInfo.dockerContainerName || sessionInfo.sessionId || sessionName;
    if ((await runner.inspectDockerContainerState?.(containerName, verbose)) === 'removed') {
      if (!sessionInfo.tool || sessionInfo.tool === 'codex') {
        if (await writerMayBeAlive(containerName, runner)) return;
        await finishCodexTask({ sessionId: containerName, homeDir: options.homeDir, verbose: verbose || process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' });
      }
      delete sessionInfo.retainedForResume;
      completeSession(sessionName, completionExitForAudit(sessionInfo.completionExitCode), verbose, sessionInfo.completionStatus ?? null);
    }
    return;
  }
  const probeOptions = { verbose, probeTimeoutMs: options.probeTimeoutMs, runnerProvider: options.isolationRunner?.isExecutingSessionStatus ? () => options.isolationRunner : getIsolationRunner, reconcilePause: true, statusProvider: options.statusProvider, exitFromLog: options.exitFromLog, backendAlive: options.backendAlive, sessionRunning: options.sessionRunning };
  if (isCompletionHandled(sessionInfo)) {
    // Issue #3209: a latch without an exit code may predate the execution itself; a session found running is un-latched so its real end gets reported.
    if (hasUnknownExitLatch(sessionInfo) && (await getIsolationSessionState(sessionName, sessionInfo, probeOptions)).running) {
      releaseCompletionLatch(sessionName, sessionInfo, { verbose, persistSnapshot: () => persistSessionSnapshot(sessionName, sessionInfo), logEvent });
      return;
    }
    if (verbose) {
      console.log(`[VERBOSE] Session ${sessionName} was already reported at ${sessionInfo.completionNotifiedAt}; finalizing without repeating the completion work (issue #2189)`);
    }
    completeSession(sessionName, completionExitForAudit(sessionInfo.completionExitCode), verbose, sessionInfo.completionStatus ?? null);
    return;
  }
  let stillRunning;
  let exitCode = null;
  let statusResult = null;
  let resolvedStatus = null;
  let observedContainerFilesystemBytes = null;
  let launchUnobserved = false;
  if (sessionInfo.isolationBackend && sessionInfo.sessionId) {
    // Isolation mode: use $ --status, with screen -ls only as a fallback
    // when the status record is unavailable. Terminal $ statuses are
    // authoritative so completed screen sessions do not stay blocked.
    const state = await getIsolationSessionState(sessionName, sessionInfo, probeOptions);
    if (activeSessions.get(sessionName) !== sessionInfo || dockerControlsInFlight.has(sessionName)) return;
    stillRunning = state.running;
    launchUnobserved = state.launchUnobserved === true;
    exitCode = state.exitCode;
    statusResult = state.statusResult;
    resolvedStatus = state.status || statusResult?.status || null;
    if (state.stale && verbose) {
      console.log(`[VERBOSE] Session ${sessionName} detected as killed/terminated despite an 'executing' status report (issue #1927 cross-check)`);
    }
    // Issue #1927: once start-command reveals the log path, record it in the
    // durable snapshot. If the bot dies and restarts after start-command has
    // garbage-collected the status record, the resumed session can still read
    // the log footer to learn whether it was killed.
    if (statusResult?.logPath && sessionInfo.logPath !== statusResult.logPath) {
      sessionInfo.logPath = statusResult.logPath;
      persistSessionSnapshot(sessionName, sessionInfo);
    }
    // Issue #2154: the same status record carries start-command's *execution*
    // UUID — the only identifier `$ --list` prints. A session launched before
    // this fix (or by a start-command whose banner we could not parse) has
    // none, so backfill it here; otherwise that session stays impossible to
    // find in the session list for its whole lifetime.
    if (statusResult?.uuid && sessionInfo.executionUuid !== statusResult.uuid) {
      if (verbose) {
        console.log(`[VERBOSE] Session ${sessionName}: recorded start-command execution UUID ${statusResult.uuid} (this is what '$ --list' shows)`);
      }
      sessionInfo.executionUuid = statusResult.uuid;
      persistSessionSnapshot(sessionName, sessionInfo);
    }
  } else {
    // Issue #1586: Non-isolation screen sessions cannot reliably detect
    // completion because start-screen keeps the screen alive via `exec bash`.
    // Auto-expire after timeout; within timeout, use screen -ls as best-effort.
    // Issue #3215: start-screen records the exit status in a marker file, so a
    // session that has one is finished with a real exit code, and a session
    // whose start-screen writes one is tracked until it appears.
    const recordedExitCode = await readScreenExitMarker(sessionInfo.exitMarkerPath, { readFile: options.readScreenExitMarkerFile });
    if (recordedExitCode !== null) sessionInfo.recordedExitCode = recordedExitCode;
    const progress = getNonIsolationSessionProgress(sessionInfo);
    const { elapsedMs: elapsed, timeoutMs } = progress;
    if (progress.finished) {
      stillRunning = false;
      exitCode = progress.exitCode;
      if (verbose) console.log(`[VERBOSE] Non-isolation session ${sessionName} finished with exit code ${exitCode} (exit status file ${sessionInfo.exitMarkerPath})`);
    } else if (progress.expired) {
      stillRunning = false;
      // The session is no longer tracked, but nothing says the work ended.
      sessionInfo.trackingExpiredAfterMs = timeoutMs;
      if (verbose) {
        console.log(`[VERBOSE] Non-isolation session ${sessionName} expired after ${Math.round(elapsed / 1000)}s (timeout: ${timeoutMs / 1000}s)`);
      }
    } else {
      stillRunning = await checkScreenSessionExists(sessionName);
      if (verbose) {
        const remainingSec = Math.round((timeoutMs - elapsed) / 1000);
        console.log(`[VERBOSE] Non-isolation session ${sessionName}: screen -ls says ${stillRunning ? 'running' : 'not found'} (timeout in ${remainingSec}s)`);
      }
    }
  }
  if (sessionInfo.isolationBackend === 'docker' && (isSessionPaused(sessionInfo) || sessionInfo.pauseCardState === 'paused')) {
    await reportDockerPause({ bot, sessionName, sessionInfo, running: stillRunning, verbose, now: options.now, alertAfterMs: options.pauseAlertAfterMs, persist: () => persistSessionSnapshot(sessionName, sessionInfo) });
    if (isSessionPaused(sessionInfo)) return;
  }
  // Acquire the warning before any lifecycle publisher can open a competing comment.
  const previousSample = sessionInfo.memoryReports?.at(-1);
  const sampleKey = JSON.stringify(previousSample);
  const observation = stillRunning && sessionInfo.isolationBackend && observeMemory(sessionInfo, statusResult, { running: !launchUnobserved, attach: argsIncludeAttachLogs(sessionInfo.args) });
  if (observation && sampleKey !== JSON.stringify(observation)) persistSessionSnapshot(sessionName, sessionInfo);
  if (stillRunning) await reportRecoveryLifecycle({ bot, sessionName, sessionInfo, statusResult, options, verbose, lookupPullRequest: () => resolvePullRequestUrlForSession(sessionInfo, { verbose, lookupLinkedPullRequest: options.lookupLinkedPullRequest, statusResult, readFile: options.readFile }), persist: () => persistSessionSnapshot(sessionName, sessionInfo), logEvent });
  if (stillRunning && sessionInfo?.command === 'fix' && !sessionInfo.recoveryLifecycle) await (options.reportFixProgress || reportFixProgress)({ bot, sessionName, sessionInfo, statusResult, verbose, persist: () => persistSessionSnapshot(sessionName, sessionInfo) });
  if (stillRunning && ['solve', 'fix'].includes(sessionInfo?.command) && !sessionInfo.recoveryLifecycle) await (options.reportSolveProgress || reportSolveProgress)({ bot, sessionName, sessionInfo, statusResult, verbose, persist: () => persistSessionSnapshot(sessionName, sessionInfo) });
  if (stillRunning || sessionInfo.killRecoveryResumed || sessionInfo.urlContext?.type === 'pull' || !getSessionIssueContext(sessionInfo)) await (options.reportLivePullRequestLink || reportLivePullRequestLink)({ completed: !stillRunning, lookupIssue: options.lookupIssue, bot, sessionName, sessionInfo, statusResult, verbose, persist: () => persistSessionSnapshot(sessionName, sessionInfo) });
  if (stillRunning && sessionInfo.isolationBackend) {
    if (observation || sessionInfo.memoryReports?.some(item => item.pending || !item.warningUrl || (item.startedAt && !item.startUrl))) {
      const persist = () => persistSessionSnapshot(sessionName, sessionInfo);
      await publishMemoryReports(sessionInfo, { ...options, persist, verbose });
      await startMemoryTrace(sessionInfo, observation, { ...options, logPath: statusResult?.logPath || sessionInfo.logPath, persist, verbose });
    }
    // Issue #2303: log markers can be an hour stale when the disk fills, and the removed container frees it again — only a live sample shows it.
    const hostDisk = await observeHostDiskForSession(sessionInfo, { statusResult, statfs: options.hostDiskProvider, verbose });
    if (hostDisk?.significant) persistSessionSnapshot(sessionName, sessionInfo);
  }
  if (stillRunning && shouldRefreshDockerFilesystemSize(sessionInfo, { stillRunning })) {
    observedContainerFilesystemBytes = await refreshDockerContainerFilesystemSizeForSession(sessionName, sessionInfo, {
      verbose,
      sizeProvider: options.dockerContainerSizeProvider,
    });
  } else if (sessionInfo?.isolationBackend === 'docker' && verbose) {
    console.log(`[VERBOSE] Session ${sessionName}: reusing the writable-layer size observed at ${sessionInfo.containerFilesystemLastObservedAt} (issue #2189: not re-walking the layer every poll)`);
  }
  if (stillRunning && Number.isFinite(observedContainerFilesystemBytes)) {
    const enforcement = await enforceContainerDiskLimitForSession(sessionName, sessionInfo, observedContainerFilesystemBytes, {
      verbose,
      killContainer: options.killDockerContainer || options.isolationRunner?.killDockerContainer,
    });
    // Let start-command observe the killed container and write its terminal
    // status before the next monitor tick builds the completion report.
    if (enforcement?.stopped) return;
  }
  if (activeSessions.get(sessionName) !== sessionInfo) return;
  if (!stillRunning) {
    console.log(`Session ${sessionName} has finished. Sending notification to chat ${sessionInfo.chatId}`);
    try {
      const finalExitCode = getSessionCompletionExitCode({ exitCode, statusResult });
      const dockerTaskContainerAction = buildDockerTaskContainerCompletionAction({
        sessionName,
        sessionInfo,
        exitCode: finalExitCode,
        status: resolvedStatus,
        env: options.env || process.env,
        verbose,
        containerRemoved: Boolean(statusResult?.unobservedExit || statusResult?.containerRemoved),
        dockerState: statusResult?.dockerState,
      });
      // Merge before any recovery can start another writer. Retained
      // containers keep their mount and an advanced merge baseline.
      if (dockerTaskContainerAction.applies) await prepareCodexForkCompletionCleanup({ action: dockerTaskContainerAction, sessionInfo, launchUnobserved, homeDir: options.homeDir, verbose, runner: options.isolationRunner || (await getIsolationRunner()) });
      // Issue #1688/#1905: Resolve the created PR from GitHub or, when its
      // linked-issue API lags, from the completed solve log.
      let pullRequestUrl = null;
      try {
        pullRequestUrl = await resolvePullRequestUrlForSession(sessionInfo, {
          verbose,
          lookupLinkedPullRequest: options.lookupLinkedPullRequest,
          statusResult,
          readFile: options.readFile,
        });
        if (pullRequestUrl && sessionInfo.resolvedPullRequestUrl !== pullRequestUrl) {
          sessionInfo.resolvedPullRequestUrl = pullRequestUrl;
          persistSessionSnapshot(sessionName, sessionInfo);
        }
      } catch (lookupError) {
        if (verbose) {
          console.log(`[VERBOSE] Pull request lookup failed for ${sessionName}: ${lookupError?.message || lookupError}`);
        }
      }
      let pullRequestState = null;
      const completionOutcome = classifySessionOutcome({ exitCode: finalExitCode, status: resolvedStatus });
      try {
        // Issue #2498: a session started on a pull request has no linked one, but its merge state still decides whether a kill is reported.
        pullRequestState = await resolveFailedSessionPullRequestState({
          pullRequestUrl: pullRequestUrl || startedPullRequestUrl(sessionInfo),
          outcome: completionOutcome,
          killEvidence: hasContainerOomEvidence({ sessionInfo, statusResult }),
          lookupPullRequestState: options.lookupPullRequestState,
          verbose,
          sessionName,
          exitCode: finalExitCode,
          status: resolvedStatus,
          logPath: statusResult?.logPath || sessionInfo?.logPath,
        });
      } catch (stateError) {
        if (verbose) console.log(`[VERBOSE] Pull request state resolution failed for ${sessionName}: ${stateError?.message || stateError}`);
      }
      // Issue #594: append an end-of-task limits snapshot/delta. Cached
      // helpers prevent parallel sessions from stampeding the upstream API.
      const limitsExtraSections = [];
      if (sessionInfo?.showLimits) {
        try {
          const showLimitsLib = await import('../../telegram/show-limits.mjs');
          const limitsLib = await import('../../limits/index.mjs');
          const { lt } = await import('../../limits/i18n.mjs');
          const endSnapshot = await showLimitsLib.captureLimitsSnapshot({
            tool: sessionInfo.tool || 'claude',
            verbose,
            limitsLib,
          });
          sessionInfo.limitsAtEnd = endSnapshot;
          const locale = sessionInfo.locale || null;
          const deltaBlock = showLimitsLib.formatLimitsDeltaBlock(sessionInfo.limitsAtStart || null, endSnapshot, { locale });
          if (deltaBlock) limitsExtraSections.push(deltaBlock);
          else {
            // Either start snapshot was missing or tool changed — fall back
            // to a plain end-of-task snapshot so the user still sees current state.
            const endBlock = showLimitsLib.formatLimitsSnapshotBlock(endSnapshot, { title: `📊 ${lt('limits_at_end', {}, { locale })}`, locale });
            if (endBlock) limitsExtraSections.push(endBlock);
          }
        } catch (limitsError) {
          if (verbose) {
            console.log(`[VERBOSE] Could not capture end-of-task limits for ${sessionName}: ${limitsError?.message || limitsError}`);
          }
        }
      }
      // Issue #2189: the last tool session id is read through the session
      // record's cache, so the working-session log is scanned once per session
      // instead of once per poll per consumer (the resume section below and the
      // automatic recovery further down both need it, and both used to scan).
      const resolveLastToolSessionId = async logPath => {
        const resolution = await resolveCachedLastToolSessionId({ sessionInfo, logPath, verbose });
        if (resolution.scanned) persistSessionSnapshot(sessionName, sessionInfo);
        return resolution.id;
      };
      // Issue #1927: for a killed /solve, offer a command using the last tool
      // session ID in the log. Issue #2189 additionally *starts* that command
      // by default (`--on-session-kill=resume`), bounded by
      // `--session-kill-resume-attempts`, so the work is not left for a human
      // to notice hours later.
      const resumeExtraSections = [];
      let killResumeCommand = null;
      try {
        const outcome = classifySessionOutcome({ exitCode: finalExitCode, status: resolvedStatus });
        const isResumableCommand = (sessionInfo?.command || 'solve') === 'solve';
        if (outcome.killed && isResumableCommand && !sessionInfo?.stopRequestedByUser && !sessionInfo?.containerResourceLimitExceeded && pullRequestState?.merged !== true) {
          const logPath = statusResult?.logPath || sessionInfo?.logPath || null;
          // The id must be the AI TOOL's session id, not the isolation session
          //   id (sessionInfo.sessionId — wrong namespace for `solve --resume`).
          //   Scan backwards through this task's captured log for its last
          //   `Session ID:` marker. Do not guess from neighboring UUID-named
          //   logs: start-command stores unrelated tasks in the same backend
          //   directory, which caused issue #2109's invalid resume id.
          const lastSessionId = await resolveLastToolSessionId(logPath);
          const resumeCommand = buildResumeCommand({ sessionInfo, lastSessionId });
          const resumeSection = formatResumeSection({ lastSessionId, command: resumeCommand });
          killResumeCommand = resumeCommand?.display || null;
          if (resumeSection) {
            resumeExtraSections.push(resumeSection);
            if (verbose) {
              console.log(`[VERBOSE] Session ${sessionName} was killed; offering resume from last session ${lastSessionId}`);
            }
          }
        }
      } catch (resumeError) {
        if (verbose) {
          console.log(`[VERBOSE] Could not build resume section for ${sessionName}: ${resumeError?.message || resumeError}`);
        }
      }
      // Issue #1945/#1988: append a "💾 Disk usage" block from repository
      // size markers and, for docker isolation, the container writable layer.
      const diskExtraSections = [];
      try {
        const diskLogPath = statusResult?.logPath || sessionInfo?.logPath || null;
        const containerFilesystemAfterBytes = Number.isFinite(observedContainerFilesystemBytes) ? observedContainerFilesystemBytes : getLastKnownDockerContainerFilesystemSize(sessionInfo);
        const diskBlock = await buildDiskDiagnosticsExtraSection(diskLogPath, {
          verbose,
          readFile: options.readFile,
          isolationBackend: sessionInfo?.isolationBackend || statusResult?.isolation || null,
          containerFilesystemStartBytes: Number.isFinite(sessionInfo?.containerFilesystemStartBytes) ? sessionInfo.containerFilesystemStartBytes : null,
          containerFilesystemAfterBytes,
        });
        if (diskBlock) diskExtraSections.push(diskBlock);
      } catch (diskError) {
        if (verbose) {
          console.log(`[VERBOSE] Could not build disk diagnostics section for ${sessionName}: ${diskError?.message || diskError}`);
        }
      }
      const dockerTaskContainerExtraSections = dockerTaskContainerAction?.extraSection ? [dockerTaskContainerAction.extraSection] : [];
      const resourceLimitExtraSections = [formatContainerResourceLimitExceededSection(sessionInfo), formatDockerCpuPenaltySection(sessionInfo)].filter(Boolean);
      // Issue #2161: a blocked subscription/account explains every other
      // symptom of the run, so it goes first in the completion message.
      const subscriptionBlockedExtraSections = [];
      try {
        const blockedSection = await buildSubscriptionBlockedExtraSection(statusResult?.logPath || sessionInfo?.logPath || null, {
          verbose,
          readFile: options.readFile,
          locale: sessionInfo?.locale || null,
          outcome: completionOutcome,
          expectedTool: sessionInfo?.tool || null,
        });
        if (blockedSection) subscriptionBlockedExtraSections.push(blockedSection);
      } catch (blockedError) {
        if (verbose) {
          console.log(`[VERBOSE] Could not build subscription block section for ${sessionName}: ${blockedError?.message || blockedError}`);
        }
      }
      // Issue #4258: a CI stop that needs a person (Actions disabled, runs
      // awaiting approval, runs that never started) is shown in Telegram too.
      const ciStopSection = await buildCiStopExtraSection(statusResult?.logPath || sessionInfo?.logPath || null, {
        verbose,
        readFile: options.readFile,
        pullRequestState,
        onStop: outcome => {
          if (completionOutcome.failed) sessionInfo.stopOutcome = { ...outcome, delivered: !!outcome.mergedAt, nextCheck: Date.now() + 300000 };
        },
      });
      if (ciStopSection) subscriptionBlockedExtraSections.push(ciStopSection);
      // Share the diagnosis and final outcome across Telegram and GitHub (#2134, #4347).
      const killReport = await buildKillCompletionSections({
        sessionName,
        sessionInfo,
        statusResult,
        exitCode: finalExitCode,
        status: resolvedStatus,
        pullRequestState,
        verbose,
        readFile: options.readFile,
        env: options.env || process.env,
      });
      // Issue #2498: a merged pull request means the work is fully done — no
      // recovery is started and no recovery or kill notice is published.
      if (killReport.skippedReason) logEvent('session_kill_report_skipped', { sessionName, reason: killReport.skippedReason, exitCode: finalExitCode ?? null, status: resolvedStatus || null, mergedAt: pullRequestState?.mergedAt || null });
      // Launch before formatting so Telegram and GitHub name the same replacement (#2134).
      let killRecovery = { resumed: false, sessionId: null, attempt: 0, maxAttempts: 0 };
      const canRecover = !sessionInfo.stopRequestedByUser && !killReport.stopped;
      const shouldAttemptKillRecovery = canRecover && (killReport.killed || killReport.oomEventOnly) && !killReport.deliberateStop && !sessionInfo?.containerResourceLimitExceeded;
      const previousRecovery = (sessionInfo.memoryToolAttempts || 0) + (sessionInfo.killRecoveryAttempts || 0) - (sessionInfo.killRecoverySessionId ? 1 : 0);
      const memory = observeMemory(sessionInfo, statusResult, { exitCode: finalExitCode, attach: argsIncludeAttachLogs(sessionInfo.args) && finalExitCode !== 0 });
      const publicMemory = { ...options, pullRequestUrl: pullRequestUrl || startedPullRequestUrl(sessionInfo), persist: () => persistSessionSnapshot(sessionName, sessionInfo), verbose };
      if (memory) {
        if (killReport.skippedReason && !memory.warningUrl) memory.suppressed = true;
        if (killReport.stopped) {
          memory.stopReason = finalExitCode === 137 ? 'Work stopped by operator. Docker stop normally sends SIGTERM before SIGKILL.' : 'Work stopped by operator.';
          if (killReport.diagnosis?.evidence?.some(line => line.includes('Edits may exist only'))) memory.stopReason += ' Edits may exist only in the stopped container. Verify preservation before cleanup.';
        } else if (killReport.deliberateStop) {
          memory.stopReason = killReport.deliberateStop.line.includes('Authentication expired — re-login required') ? 'Authentication expired — re-login required' : 'The solver stopped independently (' + killReport.deliberateStop.reason + ').';
        }
        if (memory.attachment === 'pending' && !memory.range && finalExitCode === 0) memory.attachment = 'unconfirmed';
        memory.stopped = !shouldAttemptKillRecovery && finalExitCode !== 0;
        publicMemory.persist();
        if (!killReport.skippedReason || memory.warningUrl) await publishMemoryReports(sessionInfo, publicMemory);
      }
      const limits = sessionInfo.containerResourceLimits;
      if (shouldAttemptKillRecovery && !sessionInfo.killRecoverySessionId && limits?.requested?.memoryPolicy && (killReport.oomEventOnly || hasMainOom(statusResult) || statusResult?.cgroupMemory?.oomKills > 0)) {
        const next = afterOom(limits.requested, {
          execution: statusResult?.uuid || sessionInfo.executionUuid,
          run: statusResult?.attemptNumber ?? (statusResult?.resumeCount || 0) + 1,
          container: sessionInfo.dockerContainerName || sessionName,
          kills: statusResult?.cgroupMemory?.oomKills,
          main: hasMainOom(statusResult),
          event: [sessionName, sessionInfo.killRecoveryAttempts || 0].join('/'),
        });
        if (next !== limits.requested) {
          limits.requested = next;
          limits.lastPeakBytes = statusResult?.cgroupMemory?.peakBytes;
          persistSessionSnapshot(sessionName, sessionInfo);
        }
      }
      if (killReport.killed || killReport.oomEventOnly) {
        // Issue #2408: one durable line per kill/OOM decision, so "why was this
        // (not) restarted?" can be answered from the session log afterwards.
        const decision = { executionUuid: sessionInfo.executionUuid, recoveryAttempt: sessionInfo.killRecoveryAttempts || 0, cause: killReport.diagnosis?.cause, mainOom: statusResult?.exitEvidence?.mainOom, cgroupMemory: statusResult?.cgroupMemory, exitCode: finalExitCode, status: resolvedStatus, killed: killReport.killed, oomEventOnly: killReport.oomEventOnly, deliberateStop: killReport.deliberateStop?.reason || null };
        logEvent('session_kill_recovery_decision', { sessionName, ...decision, diskLimitExceeded: Boolean(sessionInfo?.containerResourceLimitExceeded), attemptRecovery: shouldAttemptKillRecovery });
      }
      // If Telegram delivery failed after launch, the shared file already
      // contains successor output. Reuse the range frozen before the launch.
      let attemptLog = null;
      if ((killReport.stopped || killReport.killed || killReport.oomEventOnly) && argsIncludeAttachLogs(sessionInfo.args)) {
        attemptLog = sessionInfo.killRecoverySessionId ? (sessionInfo.recoveryContext?.interruptedLog ?? null) : await captureAttemptLog(statusResult?.logPath || sessionInfo.logPath, sessionLogStartBytes(sessionInfo));
      }
      const rememberRecoveryComment = url => {
        if (!killRecovery.resumed || !url) return;
        const replacement = activeSessions.get(killRecovery.sessionId);
        if (replacement?.killRecoveryOfSession !== sessionName || !replacement.recoveryLifecycle || replacement.recoveryLifecycle.commentUrl) return;
        replacement.recoveryLifecycle.commentUrl = url;
        persistSessionSnapshot(killRecovery.sessionId, replacement);
      };
      // Issue #2888: a recovery session solve refused for disk space is relaunched;
      // issue #2887: so is an in-place recovery whose command never started (126/127).
      if (shouldAttemptKillRecovery || (canRecover && !killReport.skippedReason && (isDiskRefusedRecovery({ sessionInfo, exitCode: finalExitCode }) || detectFailedInPlaceStart({ sessionInfo, exitCode: finalExitCode })))) {
        const diagnostics = killReport.sections.length ? `Original solve / container exit: ${finalExitCode}\n${killReport.sections.join('\n')}` : null;
        const recovered = await runKillRecoveryForCompletion({
          exitCode: finalExitCode,
          sessionName,
          sessionInfo,
          logPath: statusResult?.logPath || sessionInfo?.logPath || null,
          killed: true,
          env: options.env || process.env,
          runner: options.isolationRunner || null,
          others: () => activeSessions.values(),
          trackSession: options.trackSession || trackSession,
          persistSnapshot: () => persistSessionSnapshot(sessionName, sessionInfo),
          onLifecycle: recoveryLifecycleCallback({ interruptedLog: attemptLog, previousExitCode: finalExitCode, previousCause: killReport.diagnosis?.summary || statusResult?.exitReason, diagnostics, bot, sessionName, sessionInfo, pullRequestUrl, options, verbose, persist: () => persistSessionSnapshot(sessionName, sessionInfo), logEvent }),
          // Issue #2189: reuse the id already read above instead of scanning
          // the same (possibly multi-gigabyte) log a second time.
          readLastSessionId: logPath => resolveLastToolSessionId(logPath),
          // Issue #2498: the random pre-launch delay, replaceable in tests.
          sleep: options.sleepBeforeRecovery,
          locale: sessionInfo?.locale || null,
          verbose,
        });
        killRecovery = recovered.recovery;
        if (!killRecovery.resumed) logEvent('session_kill_not_recovered', { sessionName, reason: killRecovery.reason || null, policy: killRecovery.policy || null, attempt: killRecovery.attempt, maxAttempts: killRecovery.maxAttempts });
        if (killRecovery.resumed && killRecovery.sessionId) {
          // Issue #2189: remember which session took over, so the durable
          // history says what happened to this work and a restart cannot start
          // a second recovery for the same kill.
          sessionInfo.killRecoverySessionId = killRecovery.sessionId;
          if (memory) {
            const successor = activeSessions.get(killRecovery.sessionId);
            if (successor?.killRecoveryOfSession === sessionName) {
              memory.startedAt = successor.killRecoveryStartedAt || new Date().toISOString();
              memory.interrupted = true;
              memory.maxAttempts = killRecovery.maxAttempts;
              memory.recovery = killRecovery.attempt;
              successor.memoryReports = sessionInfo.memoryReports;
              await publishMemoryReports(sessionInfo, publicMemory);
              persistSessionSnapshot(killRecovery.sessionId, successor);
            }
          }
          // The first successful post can occur after trackSession.
          rememberRecoveryComment(sessionInfo.recoveryLifecycle?.commentUrl);
          persistSessionSnapshot(sessionName, sessionInfo);
          logEvent('session_kill_recovery_launched', { sessionName, recoverySessionId: killRecovery.sessionId, attempt: killRecovery.attempt, maxAttempts: killRecovery.maxAttempts, policy: killRecovery.policy || null });
        }
        if (recovered.section) killReport.sections.push(recovered.section);
      }
      if (memory?.range && killReport.skippedReason && memory.warningUrl) await finishMemoryTrace(sessionInfo, publicMemory);
      if (sessionInfo.memoryReports?.length) {
        const prior = sessionInfo.memoryReports.find(item => item.number === previousRecovery);
        if (prior?.startedAt) prior.outcome = finalExitCode === 0 ? 'completed successfully' : finalExitCode == null ? 'outcome unknown' : 'ended with exit code ' + finalExitCode;
        if (memory && !killRecovery.resumed && finalExitCode !== 0) memory.stopped = true;
        if (!killReport.skippedReason || sessionInfo.memoryReports.some(item => item.warningUrl)) await publishMemoryReports(sessionInfo, publicMemory);
      }
      if (!killRecovery.resumed && !sessionInfo.recoveryLifecycle?.outerTerminal) {
        const lifecycle = await reportRecoveryLifecycle({ bot, sessionName, sessionInfo, statusResult, running: false, exitCode: finalExitCode, nextSession: killRecovery.sessionId, reason: killRecovery.reason, pullRequestUrl, options, verbose, persist: () => persistSessionSnapshot(sessionName, sessionInfo), logEvent });
        if (lifecycle) killReport.sections.push(lifecycle);
      }
      const message = formatSessionCompletionMessage({
        sessionName,
        sessionInfo,
        statusResult,
        observedEndTime: new Date(),
        exitCode: finalExitCode,
        infoBlock: sessionInfo?.infoBlock || '',
        pullRequestUrl,
        pullRequestState,
        extraSections: [...subscriptionBlockedExtraSections, ...resourceLimitExtraSections, ...limitsExtraSections, ...killReport.sections, ...(killReport.stopped ? [] : resumeExtraSections), ...diskExtraSections, ...dockerTaskContainerExtraSections],
        resumedAs: killRecovery.resumed ? killRecovery.sessionId : null,
        recoveryCount: killRecovery.resumed ? killRecovery.attempt : null,
        launchUnobserved,
        stoppedByOperator: killReport.stopped,
        killCause: killReport.survived ? null : killReport.diagnosis?.cause || null,
      });
      // Update the original reply message if messageId is available, otherwise send new message
      let notifyFromChatId = null;
      let notifyMessageId = null;
      const notificationOptions = buildSessionNotificationOptions(sessionInfo, verbose);
      let delivered = true;
      try {
        if (sessionInfo.messageId) {
          await safeEditMessageText(bot.telegram, sessionInfo.chatId, sessionInfo.messageId, undefined, message, notificationOptions);
          notifyFromChatId = sessionInfo.chatId;
          notifyMessageId = sessionInfo.messageId;
        } else {
          const sent = await safeSendMessage(bot.telegram, sessionInfo.chatId, message, notificationOptions);
          notifyFromChatId = sent?.chat?.id || sessionInfo.chatId;
          notifyMessageId = sent?.message_id || null;
        }
      } catch (error) {
        if (!isMessageAlreadyUpdatedError(error)) {
          if (!killRecovery.resumed) throw error;
          // The replacement owns the Telegram card and possibly the same
          // execution UUID. Finish the old PR report without polling it again.
          delivered = false;
          console.warn(`[session-monitor] Telegram handoff failed for ${sessionName}: ${error.message}`);
        }
      }
      // Latch successful delivery before best-effort fan-out and cleanup (#2189).
      retainStoppedDockerTask(sessionInfo, statusResult, dockerTaskContainerAction);
      if (delivered && markCompletionHandled(sessionInfo, { exitCode: finalExitCode, status: resolvedStatus })) {
        persistSessionSnapshot(sessionName, sessionInfo);
        logEvent('session_completion_notified', { sessionName, exitCode: finalExitCode ?? null, status: resolvedStatus || null, notifiedAt: sessionInfo.completionNotifiedAt });
      }
      if (killReport.stopped || killReport.killed || killReport.survived || killReport.oomEventOnly) {
        if (memory?.range && memory.warningUrl) await finishMemoryTrace(sessionInfo, publicMemory);
        const notice =
          memory?.attachment === 'published'
            ? { posted: !!memory.warningUrl, logUploaded: true, links: memory.links }
            : await announceKillOnPullRequest({
                pullRequestUrl,
                sessionName,
                sessionInfo,
                ...killReport,
                attemptLog,
                exitCode: finalExitCode,
                recovered: killReport.survived,
                resumed: killRecovery.resumed,
                recoverySessionId: killRecovery.resumed ? killRecovery.sessionId : null,
                attempt: killRecovery.resumed ? killRecovery.attempt : null,
                maxAttempts: killRecovery.resumed ? killRecovery.maxAttempts : null,
                resumeCommand: killResumeCommand,
                runCommand: options.runCommand || undefined,
                attachLog: options.attachLog || undefined,
                verbose,
              });
        if (memory?.attachment && !killReport.survived) {
          memory.attachment = notice.logUploaded ? 'published' : 'unavailable';
          if (notice.links) memory.links = notice.links;
          await publishMemoryReports(sessionInfo, publicMemory);
        }
        rememberRecoveryComment(notice.url);
        if (verbose && !notice.posted) {
          console.log(`[VERBOSE] Killed-session notice not posted for ${sessionName}: ${notice.skipped || 'unknown reason'}`);
        }
      }
      // Issue #1688: forward the same completion message to every /subscribe-d user
      //   in their private chat with the bot. Failures are logged but don't block
      //   completion of the parent session.
      if (getSubscriberCount() > 0 && notifyFromChatId && notifyMessageId) {
        try {
          const skipUserIds = new Set();
          if (sessionInfo?.requesterUserId) skipUserIds.add(sessionInfo.requesterUserId);
          const summary = await notifySubscribers({
            bot,
            fromChatId: notifyFromChatId,
            messageId: notifyMessageId,
            fallbackText: message,
            fallbackOptions: { parse_mode: 'Markdown' },
            skipUserIds,
            verbose,
          });
          if (verbose) {
            console.log(`[VERBOSE] Subscribe notify summary for ${sessionName}: forwarded=${summary.forwarded}, sent=${summary.sent}, skipped=${summary.skipped}, failures=${summary.failures.length}`);
          }
        } catch (notifyError) {
          console.error(`[session-monitor] notifySubscribers failed for ${sessionName}:`, notifyError);
        }
      }
      await applyDockerTaskContainerCompletionAction(dockerTaskContainerAction, {
        verbose,
        removeDockerContainer: options.removeDockerContainer,
        sessionInfo,
      });
      completeSession(sessionName, completionExitForAudit(finalExitCode), verbose, resolvedStatus);
    } catch (error) {
      console.error(`Failed to send completion notification for ${sessionName}:`, error);
      sessionInfo.lastNotificationError = error.message;
      sessionInfo.lastKnownStatus = statusResult?.status || sessionInfo.lastKnownStatus || null;
      sessionInfo.lastKnownExitCode = exitCode ?? sessionInfo.lastKnownExitCode ?? null;
      if (verbose) {
        console.log(`[VERBOSE] Session ${sessionName} kept in memory so the completion notification can be retried`);
      }
    }
  }
}
/**
 * Look up the URL of a pull request linked to the issue this session worked on.
 * Returns null when the session was already operating on a PR, the URL context
 * is missing, or no linked PR exists.
 *
 * Lazy-loads the GitHub batch helper so unrelated tests/imports don't pull
 * GitHub deps. Tests can override the lookup via `options.lookupLinkedPullRequest`.
 *
 * @param {Object} sessionInfo
 * @param {Object} [options]
 * @param {boolean} [options.verbose]
 * @param {Function} [options.lookupLinkedPullRequest] - Optional override `(ctx) => Promise<string|null>`
 * @param {Object} [options.statusResult] - Completed start-command status payload, including logPath
 * @param {Function} [options.readFile] - Optional test override for reading session logs
 * @returns {Promise<string|null>} PR URL or null
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1688
 * @see https://github.com/link-assistant/hive-mind/issues/1905
 */
async function resolvePullRequestUrlForSession(sessionInfo, { verbose = false, lookupLinkedPullRequest = null, statusResult = null, readFile = fs.readFile } = {}) {
  if (sessionInfo.urlContext?.type === 'pull') return sessionInfo.urlContext.normalized || sessionInfo.url || null;
  const ctx = getSessionIssueContext(sessionInfo);
  if (!ctx) return null;
  // Issue #2189: a completion that has to be retried must not re-run the linked-PR
  // lookup (an API round trip, then a scan of the session log). The answer cannot
  // change for a session that has already finished, so remember it.
  if (typeof sessionInfo.resolvedPullRequestUrl === 'string' && sessionInfo.resolvedPullRequestUrl) {
    if (verbose) console.log(`[VERBOSE] Reusing resolved pull request ${sessionInfo.resolvedPullRequestUrl} for this session (not looked up again)`);
    return sessionInfo.resolvedPullRequestUrl;
  }
  // Issue #2891: the session's own PR (branch `issue-<n>-*`), never the first
  // linked one, which can be a parent plan PR on another issue's branch.
  const rejectedUrls = new Set();
  if (typeof lookupLinkedPullRequest === 'function') {
    const linkedPullRequestUrl = await lookupLinkedPullRequest(ctx);
    if (linkedPullRequestUrl) return linkedPullRequestUrl;
  } else {
    try {
      const linkedPullRequestUrl = await lookupSessionPullRequestUrl(ctx, { rejectedUrls, verbose });
      if (linkedPullRequestUrl) return linkedPullRequestUrl;
    } catch (error) {
      if (verbose) {
        console.log(`[VERBOSE] batchCheckPullRequestsForIssues failed for ${ctx.owner}/${ctx.repo}#${ctx.number}: ${error?.message || error}`);
      }
    }
  }
  const logPath = statusResult?.logPath || sessionInfo?.logPath || null;
  const pullRequestUrlFromLog = await resolvePullRequestUrlFromSessionLog(logPath, ctx, { verbose, readFile, rejectedUrls });
  if (pullRequestUrlFromLog) return pullRequestUrlFromLog;
  if (verbose && logPath) {
    console.log(`[VERBOSE] No PR URL found for issue ${ctx.owner}/${ctx.repo}#${ctx.number} in session log ${logPath}`);
  } else if (verbose) {
    console.log(`[VERBOSE] No session log path available for PR URL fallback for issue ${ctx.owner}/${ctx.repo}#${ctx.number}`);
  }
  return null;
}
/**
 * Start the session monitoring interval
 * @param {Object} bot - Telegraf bot instance for sending messages
 * @param {boolean} verbose - Whether to log verbose output
 * @param {number} intervalMs - Monitoring interval in milliseconds (default: 30000)
 * @returns {NodeJS.Timer} The interval timer (can be cleared with clearInterval)
 */
let runningTicks = 0;
export const monitoringBusy = () => Boolean(runningTicks || sessionsInFlight.size || dockerControlsInFlight.size || cpuPenaltyPassInFlight);

export function startSessionMonitoring(bot, verbose = false, intervalMs = 30000, options = {}) {
  checkStoppedSession = name => monitorSessions(bot, verbose, { ...options, onlySession: name, cpuPenalty: null });
  const runMonitor = () => {
    runningTicks++;
    monitorSessions(bot, verbose, options)
      .finally(() => {
        runningTicks--;
      })
      .catch(error => {
        console.error(`[session-monitor] Session monitoring tick failed: ${error.message}`);
      });
  };
  const timer = scheduleMonitor(runMonitor, intervalMs, { sessions: activeSessions, getRunner: () => options.isolationRunner || getIsolationRunner(), stop: stopTrackedDockerSession, check: checkStoppedSession, busy: dockerControlsInFlight, signal: options.signal });
  runMonitor();
  const storage = sessionStore ? `durable+in-memory (${sessionStore.snapshotPath})` : 'in-memory';
  console.log(`📊 Session monitoring started (checking every ${intervalMs / 1000} seconds, storage: ${storage})`);
  return timer;
}
/**
 * Issue #1927 (requirements #2 and #4): after a bot restart, reload the sessions
 * that were still being tracked when the previous process died and re-register
 * them so {@link monitorSessions} resumes watching them to completion. The very
 * next monitor tick re-queries each session's status — so a session that was
 * *killed while the bot was down* is finally reported (via the log-footer /
 * backend-liveness cross-check in {@link getIsolationSessionState}) instead of
 * vanishing silently.
 *
 * Only sessions persisted by this bot are resumed (they carry the chatId /
 * messageId needed to notify). The durable snapshot already contains exactly the
 * sessions that had not completed when the previous process died, because
 * completed sessions are removed from it. As a guard we additionally skip any
 * record whose startTime is after the current bot start (it cannot belong to a
 * previous run), satisfying requirement #2's "started before bot start time".
 *
 * Issue #2189 asks for the other half of that sentence — "on startup resume all
 * still-running / interrupted commands". Both cases are handled here plus the
 * first monitor tick, which runs synchronously after this function:
 *
 *   - a session that is **still running** keeps running; re-registering it is
 *     exactly what resumes it, and the bot reports it when it ends;
 *   - a session that was **interrupted** (its backend is gone, or its log footer
 *     records a kill) is detected as finished on that first tick and, under the
 *     now-default `--on-session-kill=resume`, a recovery working session is
 *     started from its last tool session id — bounded by
 *     `--session-kill-resume-attempts`, whose counter is persisted, so a job
 *     that dies every time cannot be relaunched once per bot restart forever;
 *   - a session that was already **reported** before the previous process died
 *     carries the persisted `completionNotifiedAt` latch and is finalized
 *     silently, so a restart never re-notifies.
 *
 * @param {object} [options]
 * @param {object} [options.store] - Session store to load from (default: the store set via setSessionStore).
 * @param {number} [options.botStartTime] - Epoch seconds; only sessions started strictly before this are resumed. Defaults to now.
 * @param {boolean} [options.verbose]
 * @returns {Promise<{resumed: Array<{sessionName: string, sessionInfo: object}>, skipped: Array<{sessionName: string, reason: string}>}>}
 */
export async function resumeTrackedSessions(options = {}) {
  const { store = sessionStore, verbose = false, botStartTime = Math.floor(Date.now() / 1000) } = options;
  const resumed = [];
  const skipped = [];
  if (!store) {
    if (verbose) console.log('[VERBOSE] resumeTrackedSessions: no durable session store configured, nothing to resume');
    return { resumed, skipped };
  }
  let persisted;
  try {
    persisted = options.strict ? await store.load({ strict: true }) : await store.load();
  } catch (error) {
    if (options.strict) throw error;
    console.error(`[session-monitor] resumeTrackedSessions: could not load persisted sessions: ${error.message}`);
    return { resumed, skipped };
  }
  for (const { sessionName, sessionInfo } of persisted) {
    if (activeSessions.has(sessionName)) {
      skipped.push({ sessionName, reason: 'already-tracked' });
      continue;
    }
    // Requirement #2/#4: a session that started after this bot came up cannot be
    // a leftover from a previous run, so never resume it here.
    const startMs = sessionStartMs(sessionInfo);
    if (startMs != null && startMs > botStartTime * 1000) {
      skipped.push({ sessionName, reason: 'started-after-bot-start' });
      if (verbose) console.log(`[VERBOSE] Skipping resume of ${sessionName}: started after bot start`);
      continue;
    }
    if (sessionInfo.pauseState) {
      if (sessionInfo.pauseState === 'resuming') sessionInfo.explicitResumePending = { resumeCount: 0 };
      sessionInfo.stopRequestedByUser = true;
      delete sessionInfo.pauseState;
      delete sessionInfo.pauseRequestedBy;
      delete sessionInfo.pausedAt;
      persistSessionSnapshot(sessionName, sessionInfo);
    }
    activeSessions.set(sessionName, sessionInfo);
    resumed.push({ sessionName, sessionInfo });
    logEvent('session_resumed', {
      sessionName,
      url: sessionInfo.url || null,
      command: sessionInfo.command || null,
      sessionId: sessionInfo.sessionId || null,
      startTime: sessionInfo.startTime instanceof Date ? sessionInfo.startTime.toISOString() : sessionInfo.startTime || null,
    });
    if (verbose) {
      console.log(`[VERBOSE] Resumed tracking of session ${sessionName} (url: ${sessionInfo.url || 'n/a'}, command: ${sessionInfo.command || 'n/a'}, backend: ${sessionInfo.isolationBackend || 'screen'})`);
    }
  }
  if (resumed.length > 0) {
    // Issue #2189: say how many of these are already-reported leftovers, so the
    // startup line is not read as "N sessions are still working".
    const alreadyReported = resumed.filter(({ sessionInfo }) => isCompletionHandled(sessionInfo)).length;
    console.log(`♻️  Resumed monitoring of ${resumed.length} session(s) from durable store after restart${alreadyReported > 0 ? ` (${alreadyReported} already reported, will be finalized silently)` : ''}`);
  } else if (verbose) {
    console.log('[VERBOSE] resumeTrackedSessions: no eligible sessions to resume');
  }
  return { resumed, skipped };
}
// Issue #2175: the read-only registry queries live in their own module so this
// file stays under the 1350-line early-warning threshold (see issue #1593).
const { hasActiveSessionForUrl, findStoppableSessionByUrl, hasActiveSessionForUrlAsync, getRunningTrackedIsolationSessions, getRunningSessionItems, getSessionStats, findTrackedSessionByIdentifier } = createSessionRegistryQueries({
  activeSessions,
  normalizeSessionUrl,
  isNonIsolationSessionActive,
  getIsolationSessionState,
  checkScreenSessionExists,
});
export { hasActiveSessionForUrl, findStoppableSessionByUrl, hasActiveSessionForUrlAsync, getRunningTrackedIsolationSessions, getRunningSessionItems, getSessionStats, findTrackedSessionByIdentifier };

let checkStoppedSession;
const { pauseTrackedSession, unpauseTrackedSession, resumeStoppedSession, getDockerTaskControlState, stopTrackedDockerSession, reconcileInterruptedResume } = createSessionPauseControls({
  activeSessions,
  sessionsInFlight,
  controlsInFlight: dockerControlsInFlight,
  afterStop: name => checkStoppedSession?.(name),
  findSession: findTrackedSessionByIdentifier,
  getRunner: getIsolationRunner,
  logEvent,
  persist: async (name, info, previousName) => {
    if (sessionStore && (await sessionStore.persist(name, info, { confirm: true, replaceSessionName: previousName })) === false) throw new Error('Could not persist task state.');
  },
});
export { getActiveSessions, pauseTrackedSession, unpauseTrackedSession, resumeStoppedSession, getDockerTaskControlState, stopTrackedDockerSession };
