import { correlateHostBoot } from './host-boot.mjs';
import { sessionStartMs } from './stale-executing.mjs';
import { isCompletionHandled } from '../completion-state.mjs';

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
export async function restoreSessions(options, { sessionStore, activeSessions, persistSessionSnapshot, logEvent }) {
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
    await correlateHostBoot(resumed, options);
    // Issue #2189: say how many of these are already-reported leftovers, so the
    // startup line is not read as "N sessions are still working".
    const alreadyReported = resumed.filter(({ sessionInfo }) => isCompletionHandled(sessionInfo)).length;
    console.log(`♻️  Resumed monitoring of ${resumed.length} session(s) from durable store after restart${alreadyReported > 0 ? ` (${alreadyReported} already reported, will be finalized silently)` : ''}`);
  } else if (verbose) {
    console.log('[VERBOSE] resumeTrackedSessions: no eligible sessions to resume');
  }
  return { resumed, skipped };
}
