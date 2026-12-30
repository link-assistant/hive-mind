/**
 * Bot lifecycle helpers extracted from telegram-bot.mjs (issue #1927).
 *
 * These three concerns — a periodic liveness heartbeat, resuming tracked
 * sessions on launch, and an orderly shutdown that records a final timestamped
 * marker — were inline in the bot entrypoint, where they could not be unit
 * tested and pushed the file toward the 1500-line limit (see issue #1593). They
 * are pure factories here: every external dependency (logger, clock, process,
 * console, timer) is injected, so production wiring stays identical while the
 * behaviour is exercised directly by tests.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1927
 */

import { monitorEventLoopDelay } from 'node:perf_hooks';
import { RESOURCE_PHASE_BOT_HEARTBEAT, captureResourceSnapshot, formatHeapUsage, isHeapUnderPressure, summarizeResourceSnapshot } from '../../cli/solve/resource-sampling.mjs';

const DEFAULT_HEARTBEAT_INTERVAL_MS = 60 * 1000;

/**
 * Periodic timestamped heartbeat (requirements #3/#4).
 *
 * Writes a heartbeat line on a fixed interval so the "last time the bot was
 * alive" is always discoverable from the log, even when nothing else happens.
 * That marker is what a later restart uses to decide which sessions were running
 * when the bot was last alive. The beat is wrapped so a logging failure can never
 * crash the bot, and the interval is unref'd so it never keeps the process alive
 * on its own.
 *
 * `getHandlerStats` (optional) adds the update-handler counters — how many
 * handlers held the update loop past the watchdog threshold, and how many
 * background command jobs are running — to every beat.
 *
 * @returns {{ start: () => void, stop: () => void, beat: () => void, get timer(): any }}
 */
export function createHeartbeat({ logger, getActiveSessionCount, intervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS, processImpl = process, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, captureResources = captureResourceSnapshot, resourceDiskPath = '/', getHandlerStats = null, traceLag = false } = {}) {
  let timer = null;

  const lag = traceLag ? monitorEventLoopDelay({ resolution: 20 }) : null;
  let sampling = false;
  const beat = async () => {
    try {
      let resources = null;
      try {
        if (!sampling && typeof captureResources === 'function') {
          sampling = true;
          try {
            const snapshot = captureResources({ phase: RESOURCE_PHASE_BOT_HEARTBEAT, diskPath: resourceDiskPath });
            resources = summarizeResourceSnapshot(snapshot?.then ? await snapshot : snapshot);
          } finally {
            sampling = false;
          }
        }
      } catch {
        resources = null;
      }
      let handlers;
      try {
        handlers = typeof getHandlerStats === 'function' ? getHandlerStats() : undefined;
      } catch {
        handlers = undefined;
      }
      const delay = lag?.count ? { samples: lag.count, p99Ms: lag.percentile(99) / 1e6, maxMs: lag.max / 1e6 } : null;
      if (delay) lag.reset();
      logger.heartbeat({
        ...(delay ? { eventLoopDelay: delay } : {}),
        activeSessions: typeof getActiveSessionCount === 'function' ? getActiveSessionCount(false) : undefined,
        uptimeSec: Math.floor(processImpl.uptime()),
        resources,
        ...(handlers ? { handlers } : {}),
      });
      // Issue #2189: the bot walked from 1.78 GB to 1.84 GB of RSS against its
      // own ~2 GB heap cap while re-reporting one dead session, and nothing in
      // the log said so until it died (#733). The heartbeat is the one place
      // that samples the bot itself, so it is where the warning belongs.
      if (isHeapUnderPressure(resources?.memory) && typeof logger.warn === 'function') {
        logger.warn(`Bot V8 heap is under pressure: ${formatHeapUsage(resources.memory)} — the process will abort with "JavaScript heap out of memory" if it keeps growing`, { heap: resources.memory });
      }
    } catch {
      /* heartbeat must never crash the bot */
    }
  };

  return {
    start() {
      if (timer) return;
      lag?.enable();
      timer = setIntervalImpl(beat, intervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      beat();
    },
    stop() {
      if (timer) {
        lag?.disable();
        clearIntervalImpl(timer);
        timer = null;
      }
    },
    beat,
    get timer() {
      return timer;
    },
  };
}

/**
 * Reconcile the isolation backend's own view of still-running executions.
 *
 * A host restart can leave live containers without a completion watcher.
 * A bot-only restart can leave existing log followers alive. Check both
 * cases before replaying tracked sessions (#2189). `$ --resume-all`
 * (start-command >= 0.33.0) re-attaches a watcher to what is still alive and
 * finalizes what died meanwhile; it starts no work on its own.
 *
 * Run *before* the durable store is replayed so the first monitor tick reads
 * settled state rather than racing upstream's reconciliation. An older `$`
 * without the verb, or no isolation at all, is a no-op — never an error.
 *
 * @returns {Promise<{attempted: boolean, reconciled: number, reattached: number, running: number, paused: number, unknown: number, unsupported: boolean, error: string|null}>}
 */
async function reconcileIsolationExecutions({ reconcileIsolationSessions, verbose, logger, consoleImpl }) {
  const idle = { attempted: false, reconciled: 0, reattached: 0, running: 0, paused: 0, unknown: 0, unsupported: false, error: null };
  if (typeof reconcileIsolationSessions !== 'function') return idle;
  try {
    const result = await reconcileIsolationSessions({ verbose });
    const confirmed = result?.success === true && !result.error && !result.unsupported && Array.isArray(result.executions);
    const executions = confirmed ? result.executions : [];
    const count = action => executions.filter(entry => entry?.action === action).length;
    const summary = {
      attempted: true,
      reconciled: count('reconciled'),
      reattached: count('reattached'),
      running: count('running'),
      paused: count('paused'),
      unknown: executions.filter(entry => !['running', 'paused', 'reconciled', 'reattached'].includes(entry?.action)).length,
      unsupported: result?.unsupported === true,
      error: confirmed || result?.unsupported === true ? null : result?.error || 'Missing execution inventory',
    };
    if (summary.error || summary.unknown) consoleImpl.error(`[telegram-bot] Could not confirm ${summary.error ? 'the execution inventory' : summary.unknown + ' isolated execution(s)'}. Check launcher status and completion watchers before retrying.`);
    if (summary.reconciled > 0 || summary.reattached > 0) {
      consoleImpl.log(`♻️  Reconciled ${executions.length - summary.unknown} isolated execution(s) with the isolation backend (${summary.reattached} re-attached, ${summary.reconciled} finalized after running unsupervised)`);
    } else if (verbose && !summary.error && !summary.unknown) {
      consoleImpl.log(`[VERBOSE] resume-all: ${summary.unsupported ? 'this `$` build has no --resume-all; skipped' : `${executions.length} execution(s), nothing to re-attach`}`);
    }
    logger?.event?.('isolation_executions_reconciled', summary);
    return summary;
  } catch (error) {
    // Startup reconciliation is best effort by construction: it must never be
    // able to stop the bot from coming up.
    consoleImpl.error(`[telegram-bot] Could not reconcile isolated executions: ${error?.message || error}`);
    return { ...idle, attempted: true, error: error?.message || String(error) };
  }
}

/**
 * Resume sessions left tracked by a previous run (requirements #2/#4).
 *
 * After a restart, reload sessions that were still being tracked when the
 * previous process died and re-register them so the monitor resumes watching —
 * and finally reports any that were killed while the bot was down. Logs a
 * `sessions_resumed` event either way and never throws: a resume failure must
 * not stop the bot from coming up.
 *
 * Issue #2189 added the step before it: `reconcileIsolationSessions`
 * (`$ --resume-all`) settles the isolation backend's own record of what is
 * still running, so the replayed sessions are matched against the truth.
 *
 * @returns {Promise<{ resumed: any[], skipped: any[], reconciliation: object, error?: Error }>}
 */
export async function resumeSessionsOnLaunch({ resumeTrackedSessions, reconcileIsolationSessions = null, botStartTime, verbose = false, logger, consoleImpl = console } = {}) {
  const reconciliation = await reconcileIsolationExecutions({ reconcileIsolationSessions, verbose, logger, consoleImpl });
  try {
    const { resumed, skipped } = await resumeTrackedSessions({ botStartTime, verbose });
    if (resumed.length > 0) {
      consoleImpl.log(`♻️  Resumed ${resumed.length} session(s) from previous run`);
    }
    logger?.event?.('sessions_resumed', {
      resumed: resumed.length,
      skipped: skipped.length,
      sessions: resumed.map(r => r.sessionName),
    });
    return { resumed, skipped, reconciliation };
  } catch (error) {
    consoleImpl.error(`[telegram-bot] Failed to resume tracked sessions: ${error.message}`);
    logger?.error?.('Failed to resume tracked sessions', { error: error.message });
    return { resumed: [], skipped: [], reconciliation, error };
  }
}

/**
 * Build the shutdown signal handler (requirement #3).
 *
 * Records a `bot_shutdown` event (with a timestamp) so the log shows the bot
 * stopped cleanly — the ABSENCE of this line before the next startup is exactly
 * how a later analysis tells an orderly stop apart from a hard kill. The
 * mutation of module state (the `isShuttingDown` flag, aborting the launch
 * controller, clearing timers, stopping the queue) stays with the caller via the
 * injected `onShutdown` / `cleanup` closures, so the timer references live where
 * they are created. Stop polling promptly, then wait for asynchronous cleanup.
 *
 * @returns {(signal: string) => Promise<void>}
 */
export function createShutdownHandler({ logger, getActiveSessionCount, verbose = false, onShutdown, cleanup, strictCleanup = false, bot, processImpl = process, consoleImpl = console } = {}) {
  return async function handleShutdownSignal(signal) {
    if (typeof onShutdown === 'function') onShutdown();
    try {
      logger.event('bot_shutdown', {
        signal,
        pid: processImpl.pid,
        ppid: processImpl.ppid,
        activeSessions: typeof getActiveSessionCount === 'function' ? getActiveSessionCount(false) : undefined,
        uptimeSec: Math.floor(processImpl.uptime()),
      });
    } catch {
      /* a logging failure must never block shutdown */
    }
    if (verbose) consoleImpl.log(`[VERBOSE] Signal: ${signal}, PID: ${processImpl.pid}, PPID: ${processImpl.ppid}`);
    // Start both immediately. Even a synchronous checkpoint failure must
    // leave the poller stopped, and a poll failure must not abandon a write.
    const flush = async () => typeof cleanup === 'function' && cleanup();
    const stop = async () => typeof bot?.stop === 'function' && bot.stop(signal);
    const [checkpoint, polling] = await Promise.allSettled([flush(), stop()]);
    if (polling.status === 'rejected') throw polling.reason;
    if (strictCleanup && checkpoint.status === 'rejected') throw checkpoint.reason;
  };
}
