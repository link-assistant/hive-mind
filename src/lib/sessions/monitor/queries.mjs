import { pendingCompletion } from './launch-state.mjs';
import { taskKey, taskOperation } from '../task-operation.mjs';
import { currentProgress } from '../current-progress.mjs';
/**
 * Read-only queries over the session-monitor registry.
 *
 * Extracted from lib/sessions/monitor/index.mjs (issue #2175) so that file stays under
 * the 1350-line early-warning threshold the CI file-headroom check enforces
 * (long files cause concurrent PR merge conflicts — issue #1593).
 *
 * These functions never mutate the registry beyond refreshing the cached
 * last-known status of a session that turned out to have finished, which is
 * exactly what the monitor itself does on the next poll. They are exposed
 * through a factory so the registry Map and the liveness helpers stay private
 * to lib/sessions/monitor/index.mjs.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2175
 */
import { getNonIsolationSessionProgress } from '../../cli/start-screen-exit-marker.mjs';

/**
 * Bind the registry queries to a session-monitor instance.
 *
 * @param {object} deps
 * @param {Map<string, object>} deps.activeSessions in-memory session registry
 * @param {(url: string) => string} deps.normalizeSessionUrl
 * @param {(sessionName: string, sessionInfo: object, verbose?: boolean) => boolean} deps.isNonIsolationSessionActive
 * @param {(sessionName: string, sessionInfo: object, options?: object) => Promise<object>} deps.getIsolationSessionState
 * @param {(sessionName: string) => Promise<boolean>} deps.checkScreenSessionExists
 * @returns {{hasActiveSessionForUrl: Function, findStoppableSessionByUrl: Function, hasActiveSessionForUrlAsync: Function, getRunningTrackedIsolationSessions: Function, getRunningSessionItems: Function, getSessionStats: Function, findTrackedSessionByIdentifier: Function}}
 */
import { matchesTaskLink } from '../task-target.mjs';
export function createSessionRegistryQueries({ activeSessions, normalizeSessionUrl, isNonIsolationSessionActive, getIsolationSessionState, checkScreenSessionExists }) {
  /**
   * Issue #1567: Check if there's an active session for a given URL.
   * This prevents concurrent sessions on the same PR/issue, which causes
   * iteration number jumps, duplicate "Ready to merge" comments, and other
   * inconsistencies when two auto-restart-until-mergeable processes run
   * simultaneously.
   *
   * Issue #1586: Non-isolation sessions (plain start-screen) cannot reliably
   * detect completion because the screen stays alive via `exec bash`. To avoid
   * permanent false positives, non-isolation sessions are auto-expired after
   * NON_ISOLATION_SESSION_TIMEOUT_MS (10 minutes); issue #3215: a session whose
   * start-screen records its exit status is done once that status exists and
   * otherwise expires only after 24 hours. Within that window they
   * still block duplicate commands for the same URL, which prevents accidental
   * re-runs. Isolation-backed sessions have no timeout since their completion
   * is reliably detected by monitorSessions().
   *
   * @param {string} url - The GitHub URL to check (issue or PR URL)
   * @param {boolean} verbose - Whether to log verbose output
   * @returns {{isActive: boolean, sessionName: string|null}} Whether an active session exists for this URL
   */
  function hasActiveSessionForUrl(url, verbose = false) {
    if (!url) return { isActive: false, sessionName: null };
    // Normalize the URL for comparison (remove trailing slashes, fragments, etc.)
    const normalizedUrl = normalizeSessionUrl(url);
    for (const [sessionName, sessionInfo] of activeSessions.entries()) {
      if (pendingCompletion(sessionInfo) || (sessionInfo.retainedForResume && !sessionInfo.explicitResumePending)) continue;
      // Issue #1586: Auto-expire non-isolation sessions after timeout
      if (!sessionInfo.isolationBackend && !isNonIsolationSessionActive(sessionName, sessionInfo, verbose)) {
        continue;
      }
      if ((sessionInfo.url && normalizeSessionUrl(sessionInfo.url) === normalizedUrl) || matchesTaskLink(url, sessionInfo, { includeChildren: false })) {
        if (verbose) {
          const mode = sessionInfo.isolationBackend ? `isolation:${sessionInfo.isolationBackend}` : 'non-isolation (timeout-based)';
          console.log(`[VERBOSE] Found active session for URL ${url}: ${sessionName} (${mode})`);
        }
        return { isActive: true, sessionName };
      }
    }
    if (verbose) {
      console.log(`[VERBOSE] No active session found for URL ${url}`);
    }
    return { isActive: false, sessionName: null };
  }
  const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  /**
   * Issue #1871: Find a tracked, still-running session for a GitHub issue/PR URL
   * and report whether its start-command session UUID is available for a
   * graceful stop request.
   *
   * The `/stop <url>` Telegram flow originally consulted only the in-memory solve
   * queue. But a `/solve` or `/codex` that starts immediately (queue empty)
   * dispatches straight to a detached isolation session and is removed from the
   * queue's `processing` Map the moment it is launched. From that point on the
   * session-monitor's in-memory registry is the only place that still knows the
   * URL → start-command-UUID mapping, so `/stop <url>` reported "no task found"
   * even though the task was clearly running. This helper exposes that registry
   * so the stop flow can recover the UUID and interrupt the session.
   *
   * A session is stoppable when it was launched with an isolation backend and its
   * start-command UUID is UUID-shaped (the value `$ --stop <uuid>` expects). Plain
   * non-isolation screen sessions are reported but marked `stoppable: false`
   * because `$ --stop` cannot interrupt them.
   *
   * @param {string} url - GitHub issue or PR URL (any normalization)
   * @param {boolean} verbose - Whether to log verbose output
   * @returns {{ sessionName: string, sessionId: string|null, sessionInfo: Object,
   *   isolationBackend: string|null, stoppable: boolean }|null} Match or null
   */
  function findStoppableSessionByUrl(url, verbose = false, { includeRetained = false } = {}) {
    if (!url) return null;
    const normalizedUrl = normalizeSessionUrl(url);
    let retained = null;
    for (const [sessionName, sessionInfo] of activeSessions.entries()) {
      if (((sessionInfo.retainedForResume || pendingCompletion(sessionInfo)) && !includeRetained) || ((!sessionInfo.url || normalizeSessionUrl(sessionInfo.url) !== normalizedUrl) && taskKey(url) !== taskKey(sessionInfo.url) && !matchesTaskLink(url, sessionInfo, { includeChildren: false }))) {
        continue;
      }
      // Issue #1586: skip expired non-isolation sessions — they are no longer running.
      if (!sessionInfo.isolationBackend && !isNonIsolationSessionActive(sessionName, sessionInfo, verbose)) {
        continue;
      }
      // The UUID `$ --stop` expects is the start-command session id. For
      // isolation sessions it is tracked either as sessionInfo.sessionId or as
      // the (UUID-shaped) session key itself.
      const candidateId = sessionInfo.dockerContainerName || sessionInfo.sessionId || sessionName;
      const sessionId = SESSION_UUID_RE.test(candidateId) || sessionInfo.isolationBackend === 'docker' ? candidateId : null;
      const stoppable = Boolean(sessionInfo.isolationBackend && sessionId);
      if (verbose) {
        const mode = sessionInfo.isolationBackend ? `isolation:${sessionInfo.isolationBackend}` : 'non-isolation';
        console.log(`[VERBOSE] findStoppableSessionByUrl: matched ${sessionName} for ${url} (${mode}, stoppable=${stoppable})`);
      }
      const match = {
        sessionName,
        sessionId,
        sessionInfo,
        isolationBackend: sessionInfo.isolationBackend || null,
        stoppable,
      };
      if (!sessionInfo.retainedForResume) return match;
      if (!retained || new Date(sessionInfo.startTime) > new Date(retained.sessionInfo.startTime)) retained = match;
    }
    if (verbose) {
      console.log(`[VERBOSE] findStoppableSessionByUrl: no tracked session for ${url}`);
    }
    return retained;
  }
  /**
   * Async active-session check for command handlers.
   *
   * Isolation-backed sessions are refreshed through `$ --status` before they
   * block a duplicate URL, so completed screen-isolated runs no longer require
   * waiting for the background polling interval.
   *
   * @param {string} url - The GitHub URL to check
   * @param {boolean} verbose - Whether to log verbose output
   * @param {Object} [options] - Test/support options
   * @param {Function} [options.statusProvider] - Optional `$ --status` provider
   * @returns {Promise<{isActive: boolean, sessionName: string|null, status?: string|null}>}
   */
  async function hasActiveSessionForUrlAsync(url, verbose = false, options = {}) {
    if (!url) return { isActive: false, sessionName: null };
    const normalizedUrl = normalizeSessionUrl(url);
    for (const [sessionName, sessionInfo] of activeSessions.entries()) {
      if (sessionName === options.exceptSessionName) continue;
      if (options.operation && taskOperation(sessionInfo) !== options.operation) continue;
      if ((!sessionInfo.url || normalizeSessionUrl(sessionInfo.url) !== normalizedUrl) && taskKey(url) !== taskKey(sessionInfo.url) && !matchesTaskLink(url, sessionInfo, { includeChildren: false })) {
        continue;
      }
      if (sessionInfo.explicitResumePending) return { isActive: true, sessionName, status: 'resuming' };
      if (pendingCompletion(sessionInfo) || sessionInfo.retainedForResume) continue;
      if (!sessionInfo.isolationBackend) {
        if (isNonIsolationSessionActive(sessionName, sessionInfo, verbose)) {
          return { isActive: true, sessionName, status: null };
        }
        continue;
      }
      const state = await getIsolationSessionState(sessionName, sessionInfo, {
        verbose,
        statusProvider: options.statusProvider,
      });
      if (state.running) {
        if (verbose) {
          console.log(`[VERBOSE] Found executing isolated session for URL ${url}: ${sessionName} (status: ${state.status || 'unknown'})`);
        }
        return { isActive: true, sessionName, status: state.status || null };
      }
      if (verbose) {
        console.log(`[VERBOSE] Isolated session ${sessionName} for URL ${url} is no longer running (status: ${state.status || 'unknown'}), allowing retry while monitor sends completion`);
      }
      sessionInfo.lastKnownStatus = state.status || null;
      sessionInfo.lastKnownExitCode = state.exitCode ?? null;
    }
    if (verbose) {
      console.log(`[VERBOSE] No active session found for URL ${url}`);
    }
    return { isActive: false, sessionName: null };
  }
  /**
   * Refresh tracked isolation sessions and count only those that are executing.
   *
   * @param {boolean} verbose - Whether to log verbose output
   * @param {Object} [options] - Test/support options
   * @param {Function} [options.statusProvider] - Optional `$ --status` provider
   * @returns {Promise<{count: number, sessions: string[], byTool: Object}>}
   */
  async function getRunningTrackedIsolationSessions(verbose = false, options = {}) {
    const sessions = [];
    const byTool = {};
    for (const [sessionName, sessionInfo] of activeSessions.entries()) {
      if (!sessionInfo.isolationBackend) continue;
      if (!sessionInfo.explicitResumePending) {
        if (pendingCompletion(sessionInfo) || sessionInfo.retainedForResume) continue;
        const state = await getIsolationSessionState(sessionName, sessionInfo, { verbose, statusProvider: options.statusProvider });
        if (!state.running) {
          sessionInfo.lastKnownStatus = state.status || null;
          sessionInfo.lastKnownExitCode = state.exitCode ?? null;
          continue;
        }
        if (state.status === 'paused') continue;
      }
      const tool = sessionInfo.tool || 'claude';
      sessions.push(sessionName);
      byTool[tool] = (byTool[tool] || 0) + 1;
    }
    return { count: sessions.length, sessions, byTool };
  }
  /**
   * Return the currently-executing tracked sessions with the details needed to
   * render them as a clickable list in `/queue`: the issue/PR
   * `url`, the `tool`, the start time, and (for isolation sessions) the backend
   * status. Both isolation and non-isolation screen sessions are included so the
   * list matches what is actually executing — the queue's own in-memory
   * `processing` Map is empty once a task has been dispatched to a detached
   * session, which is why executing tasks were previously not listed.
   *
   * Liveness is determined the same way as {@link monitorSessions}: isolation
   * sessions via `$ --status`, non-isolation screen sessions via a timeout window
   * plus a best-effort `screen -ls` check.
   *
   * @param {boolean} verbose - Whether to log verbose output
   * @param {Object} [options] - Test/support options
   * @param {Function} [options.statusProvider] - Optional `$ --status` provider
   * @param {Function} [options.screenChecker] - Optional screen-existence checker
   * @returns {Promise<Array<{sessionName: string, url: string|null, tool: string, status: string|null, startTime: (Date|string|number|null), rootStartTime: (Date|string|number|null), recoveries: number, isolationBackend: (string|null)}>>}
   * @see https://github.com/link-assistant/hive-mind/issues/1837
   */
  async function getRunningSessionItems(verbose = false, options = {}) {
    const items = [];
    const screenChecker = options.screenChecker || checkScreenSessionExists;
    for (const [sessionName, sessionInfo] of activeSessions.entries()) {
      if (pendingCompletion(sessionInfo) || (sessionInfo.retainedForResume && !sessionInfo.explicitResumePending)) continue;
      let running;
      let status = null;
      let pausedAt = null;
      let processIds = sessionInfo.processIds || {};
      let screenSessionName = sessionInfo.screenSessionName || sessionName;
      if (sessionInfo.explicitResumePending) {
        status = 'resuming';
      } else if (sessionInfo.isolationBackend) {
        // Forward every injectable seam so the listing applies the same #1927
        // stale-`executing` reconciliation the monitor does — a session that
        // start-command still reports as `executing` but whose backend is gone (or
        // whose log footer shows a kill) must not be listed as running — and so the
        // whole path stays controllable from tests.
        const state = await getIsolationSessionState(sessionName, sessionInfo, {
          verbose,
          statusProvider: options.statusProvider,
          exitFromLog: options.exitFromLog,
          backendAlive: options.backendAlive,
          sessionRunning: options.sessionRunning,
        });
        running = state.running;
        status = state.status || null;
        pausedAt = state.statusResult?.pausedAt || sessionInfo.pausedAt;
        processIds = state.statusResult?.processIds || processIds;
        screenSessionName = state.statusResult?.screenSessionName || state.statusResult?.sessionName || screenSessionName;
        if (!running) {
          sessionInfo.lastKnownStatus = state.status || null;
          sessionInfo.lastKnownExitCode = state.exitCode ?? null;
          continue;
        }
      } else {
        // Issue #3215: a recorded exit status means the work is done.
        const progress = getNonIsolationSessionProgress(sessionInfo);
        if (progress.finished || progress.expired) {
          if (verbose) {
            console.log(`[VERBOSE] Non-isolation session ${sessionName} ${progress.finished ? `finished with exit code ${progress.exitCode}` : `expired after ${Math.round(progress.elapsedMs / 1000)}s`}; excluded from running list`);
          }
          continue;
        }
        running = await screenChecker(sessionName);
        if (!running) {
          continue;
        }
      }
      items.push({
        sessionName,
        sessionId: sessionInfo.sessionId || null,
        executionUuid: sessionInfo.executionUuid || null,
        processIds,
        screenSessionName,
        url: sessionInfo.url || null,
        ...(sessionInfo.command && { operation: taskOperation(sessionInfo) }),
        ...(sessionInfo.resolvedIssueUrl && { resolvedIssueUrl: sessionInfo.resolvedIssueUrl }),
        tool: sessionInfo.tool || 'claude',
        status,
        ...(status === 'paused' ? { pausedAt } : {}),
        startTime: sessionInfo.startTime || null,
        // Issue #2408: a recovery session restarts `startTime`; the queue shows
        // the whole work's active time and how often it had to be recovered.
        rootStartTime: sessionInfo.rootStartTime || null,
        ...(sessionInfo.solveProgress || sessionInfo.fixProgress || sessionInfo.worker ? { progress: currentProgress(sessionInfo) } : {}),
        recoveries: sessionInfo.killRecoveryResumed && Number.isFinite(sessionInfo.killRecoveryAttempts) ? sessionInfo.killRecoveryAttempts : 0,
        isolationBackend: sessionInfo.isolationBackend || null,
      });
    }
    if (verbose) {
      console.log(`[VERBOSE] getRunningSessionItems found ${items.length} running session(s)`);
    }
    return items;
  }
  /**
   * Get statistics about session tracking
   * @param {boolean} verbose - Whether to log verbose output
   * @returns {Object} Statistics object
   */
  function getSessionStats(verbose = false) {
    const sessions = Array.from(activeSessions.values());
    const isolated = sessions.filter(s => s.isolationBackend);
    if (verbose) {
      console.log(`[VERBOSE] Session stats: ${sessions.length} total, ${isolated.length} isolated`);
    }
    return {
      total: activeSessions.size,
      executing: sessions.filter(session => session.explicitResumePending || (!session.paused && !session.retainedForResume && !pendingCompletion(session))).length,
      paused: sessions.filter(session => session.paused).length,
      executed: 0,
      successful: 0,
      failed: 0,
      isolated: isolated.length,
      storageType: 'in-memory',
    };
  }

  /**
   * Issue #4069: find a tracked session by any identifier the chat shows for it:
   * the tracking key, the start-command session UUID, the execution UUID, or the
   * root session of a kill-recovery chain (the chat keeps showing the root
   * session, #2301). `/after <uuid>` and `/enqueue <uuid>` wait for it.
   *
   * @param {string|string[]|Set<string>} identifiers
   * @returns {{ sessionName: string, sessionInfo: Object }|null}
   */
  function findTrackedSessionByIdentifier(identifiers) {
    const wanted = new Set([...(typeof identifiers === 'string' ? [identifiers] : identifiers || [])].filter(Boolean).map(value => String(value).toLowerCase()));
    if (wanted.size === 0) return null;
    let related = null;
    for (const [sessionName, sessionInfo] of activeSessions.entries()) {
      // Issue #1586: an expired non-isolation session is no longer running.
      if (!sessionInfo?.isolationBackend && !isNonIsolationSessionActive(sessionName, sessionInfo, false)) continue;
      const names = [sessionName, sessionInfo?.sessionId, sessionInfo?.executionUuid, sessionInfo?.dockerContainerName];
      if (names.some(name => name && wanted.has(String(name).toLowerCase()))) return { sessionName, sessionInfo };
      if ([sessionInfo?.rootSessionName, sessionInfo?.killRecoveryOfSession].some(name => name && wanted.has(String(name).toLowerCase()))) related = { sessionName, sessionInfo };
    }
    return related;
  }

  return { hasActiveSessionForUrl, findStoppableSessionByUrl, hasActiveSessionForUrlAsync, getRunningTrackedIsolationSessions, getRunningSessionItems, getSessionStats, findTrackedSessionByIdentifier };
}
