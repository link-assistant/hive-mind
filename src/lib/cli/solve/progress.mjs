import { checkoutStatus, checkoutPhases } from './checkout-progress.mjs';
/**
 * `/solve` phase markers shared by `solve` and the Telegram session monitor
 * (issue #4091), modelled on the `/fix` markers (issue #3326).
 *
 * After its AI session, `solve` uploads the log and then monitors the pull
 * request (`--auto-restart-until-mergeable`, on by default). That phase can
 * take hours; the Telegram reply used to say `⏳ Executing...` the whole time.
 * `solve` now prints one `[HIVE-MIND SOLVE] {json}` line per phase change and
 * per watch-loop check:
 *
 *   {"phase":"watch","blocker":"ci_pending","detail":"W pending, concurrency queue, 0 jobs, for 3h 12m",
 *    "check":87,"since":"…","deadline":"…","at":"…"}
 *
 * and the monitor turns the latest one into the reply header. The header is
 * redrawn every SOLVE_PROGRESS_REFRESH_MS to update the elapsed time.
 *
 * The kill diagnostics read the same marker to say what the session was doing
 * when it was stopped.
 *
 * Kept free of GitHub/network imports so the Telegram bot can load it cheaply.
 */
import { buildSessionNotificationOptions, deliverProgress, observeDelivery } from '../../sessions/delivery.mjs';
import { readLogTailText } from '../../logging/bounded-read.mjs';
import { editTaskStatus } from '../../telegram/messages/task-status.mjs';
import { formatExecutingWorkSessionMessage } from '../../logging/work-session-formatting.mjs';
import { t } from '../../i18n/i18n.mjs';

const checkoutLabels = { cloning: '📥 Cloning repository', 'clone-retry': '⏳ Retrying clone', 'clone-failed': '❌ Clone failed', reusing: '📂 Reusing checkout', fetching: '📥 Fetching updates', checkout: '🔧 Preparing checkout', last_transfer: 'Since last transfer update', silent: 'No new progress reported', clone_time: 'Clone time' };
function text(locale, key, fallback, params = {}) {
  if (locale) return t(key, params, { locale });
  return Object.entries(params).reduce((out, [name, value]) => out.split(`{{${name}}}`).join(String(value)), fallback);
}

import { SOLVE_PROGRESS_MARKER, parseSolveProgressEvent } from './progress-event.mjs';
export { SOLVE_PROGRESS_MARKER, SOLVE_PROGRESS_PHASES, parseSolveProgressEvent } from './progress-event.mjs';

/** Bytes of log tail inspected per monitor tick. A watch check prints a few KB. */
export const SOLVE_PROGRESS_TAIL_BYTES = 65536;

/** The reply is redrawn at least this often while a phase lasts (the monitor ticks every 30 s). */
export const SOLVE_PROGRESS_REFRESH_MS = 5 * 60 * 1000;

export function solveProgressLogLine(event) {
  return `${SOLVE_PROGRESS_MARKER} ${JSON.stringify({ ...event, at: event.at || new Date().toISOString() })}`;
}

let lastEmittedEvent = null;

/**
 * Print a `/solve` progress marker on stdout (the session log the Telegram
 * monitor tails) and remember it, so the interrupt handler can name the phase
 * it interrupted.
 */
export function emitSolveProgress(event, { write = line => console.log(line) } = {}) {
  const stamped = { ...event, at: event.at || new Date().toISOString() };
  lastEmittedEvent = stamped;
  try {
    write(solveProgressLogLine(stamped));
  } catch {
    // Progress reporting never breaks the session.
  }
  return stamped;
}

/** The last marker this process printed, or null. */
export const getLastSolveProgress = () => lastEmittedEvent;

/** Tests only. */
export const resetSolveProgressForTests = () => {
  lastEmittedEvent = null;
};

/** The single-line reply header for a `/solve` progress event. @telegram-markdown */
export function formatSolveProgressStatus(event, { locale = null, now = Date.now() } = {}) {
  if (!event) return null;
  const checkout = checkoutStatus(event, now, key => text(locale, 'telegram.solve_progress.' + key.replaceAll('-', '_'), checkoutLabels[key]));
  if (checkout) return checkout;
  const params = {
    detail: [{ codex: 'Codex', claude: 'Claude', gemini: 'Gemini', opencode: 'OpenCode', agent: 'Agent', qwen: 'Qwen', antigravity: 'Antigravity' }[event.provider] || null, Number.isFinite(Date.parse(event.resetAt)) ? new Date(event.resetAt).toISOString() : null]
      .filter(Boolean)
      .map(v => ' · ' + v)
      .join(''),
  };
  if (event.phase === 'awaiting-log') return text(locale, 'telegram.solve_progress.awaiting_log', '⏳ Awaiting log');
  if (event.phase === 'unknown') return text(locale, 'telegram.solve_progress.unknown', '❔ Task status unknown');
  if (event.phase === 'waiting-limits') return text(locale, 'telegram.solve_progress.waiting_limits', '⏳ Waiting for usage limits{{detail}}', params);
  if (event.phase === 'verifying') return text(locale, 'telegram.solve_progress.verifying', '⏳ Waiting for verified access{{detail}}', params);
  if (event.phase === 'resuming') return text(locale, 'telegram.solve_progress.resuming', '🔄 Resuming{{detail}}', params);
  if (event.phase === 'sleeping') return text(locale, 'telegram.solve_progress.sleeping', '⏳ Waiting before retry{{detail}}', params);
  if (event.phase === 'uploading-log') return text(locale, 'telegram.solve_progress.uploading_log', '📎 Uploading the session log...');
  if (event.phase !== 'watch') return text(locale, 'telegram.work_session_executing', '⏳ Executing...');
  const since = new Date(event.since ?? NaN).getTime();
  if (!Number.isFinite(since)) return text(locale, 'telegram.solve_progress.watching', '⏳ Monitoring');
  const elapsedSeconds = Math.floor(Math.max(0, now - since) / 1000);
  return text(locale, 'telegram.solve_progress.elapsed', '⏳ Monitoring for {{minutes}}m {{seconds}}s', { minutes: Math.floor(elapsedSeconds / 60), seconds: elapsedSeconds % 60 });
}

/** The full Telegram reply text for a running `/solve` session. @telegram-markdown */
export function formatSolveProgressMessage({ event, sessionName, sessionInfo = {}, locale = null, now = Date.now() }) {
  const status = formatSolveProgressStatus(event, { locale, now });
  if (!status) return null;
  return formatExecutingWorkSessionMessage({ sessionName, executionUuid: sessionInfo.executionUuid || null, isolationBackend: sessionInfo.isolationBackend || null, infoBlock: sessionInfo.infoBlock || '', locale, header: status });
}

/** Identity of what the reply shows, without the ticking clocks; plus a refresh bucket. */
const progressKey = (event, now) => JSON.stringify([event.phase, event.resetAt, event.reason, event.provider, event.since || null, event.attempt, event.step, event.percent, event.phase === 'cloning' ? Math.floor(now / 30000) : null, event.phase === 'watch' ? Math.floor(now / SOLVE_PROGRESS_REFRESH_MS) : null]);

/**
 * Mirror the latest `/solve` progress marker into the Telegram reply.
 *
 * A known log may appear shortly after launch. Missing status evidence
 * must never supply a new execution marker or overwrite a current wait.
 */
export async function reportSolveProgress({ bot, sessionName, sessionInfo, statusResult = null, verbose = false, readTail = readLogTailText, persist = () => {}, now = Date.now(), editMessage = editTaskStatus } = {}) {
  try {
    if (!sessionInfo || !['solve', 'fix'].includes(sessionInfo.command) || sessionInfo.recoveryLifecycle) return null;
    const state = sessionInfo.solveProgress || {};
    const logPath = statusResult?.logPath || sessionInfo.logPath || null;
    // An unavailable status probe may supply no path at all. In that case
    // we have no evidence about log availability and leave the card alone.
    if (!logPath) return null;
    const text = await readTail(logPath, { maxBytes: SOLVE_PROGRESS_TAIL_BYTES });
    observeDelivery(sessionInfo, text, persist, now);
    const tail = parseSolveProgressEvent(text);
    if (tail?.phase === 'executing' && Number.isFinite(Date.parse(tail.at)) && !(Date.parse(tail.at) <= Date.parse(sessionInfo.lastExecutionAt))) {
      sessionInfo.lastExecutionAt = tail.at;
      persist();
    }
    let event = state.pending && (!tail || Date.parse(tail.at) <= Date.parse(state.pending.at)) ? state.pending : tail;
    // Start the grace period at launch, so a bot restart cannot reset it.
    // Timestamp the placeholder at launch to let late log records replace it.
    const launch = new Date(sessionInfo.launchedAt || sessionInfo.startTime).getTime();
    const prior = state.pending || state.event;
    const awaiting = !text && now - launch < 90000;
    if (!event && checkoutPhases.includes(prior?.phase)) event = prior;
    // Only enter this state during startup. A missing tail on an older
    // session can be part of terminal reconciliation (including a sticky
    // Docker OOM flag), where a new placeholder would be misleading.
    if (!tail && !sessionInfo.fixProgress && Number.isFinite(launch) && (prior?.reason === 'missing-log' || (!prior && !state.phase && awaiting))) {
      event = { phase: awaiting ? 'awaiting-log' : 'unknown', at: new Date(launch).toISOString(), reason: 'missing-log' };
    }
    const evidence = event || state.event;
    // A stale upload cannot describe an indefinite quiet period. An explicit
    // wait survives rollover until its probe is overdue or the worker resumes.
    if (evidence && ((evidence.phase === 'uploading-log' && now - Date.parse(evidence.at) > 2 * SOLVE_PROGRESS_REFRESH_MS) || (['verifying', 'waiting-limits', 'sleeping'].includes(evidence.phase) && now - Date.parse(evidence.nextCheck) > 2 * SOLVE_PROGRESS_REFRESH_MS))) {
      event = { phase: 'unknown', at: evidence.at, reason: 'stale' };
    }
    if (!event || sessionInfo.completionStatus || [state.pending, state.event, sessionInfo.fixProgress?.event, sessionInfo.fixProgress?.pending].some(previous => Date.parse(event.at) < Date.parse(previous?.at))) return null;
    if (event.phase === 'finished') return null; // the completion message follows
    const key = progressKey(event, now);
    if (key === state.key) {
      if (state.pending || Date.parse(event.at) > Date.parse(state.event?.at)) {
        sessionInfo.solveProgress = { ...state, pending: undefined, event };
        persist();
      }
      return null;
    }
    const locale = sessionInfo.locale || null;
    const message = formatSolveProgressMessage({ event, sessionName, sessionInfo, locale, now });
    if (!message || !bot?.telegram || !sessionInfo.messageId) return null;
    const delivered = await deliverProgress(sessionInfo, now, () => editMessage(bot.telegram, sessionInfo.chatId, sessionInfo.messageId, undefined, message, { locale, ...buildSessionNotificationOptions(sessionInfo, verbose) }));
    if (!delivered) {
      sessionInfo.solveProgress = { ...state, pending: event, pendingHeader: formatSolveProgressStatus(event, { locale, now }) };
      persist();
    }
    if (delivered) {
      // The live PR link redraws the reply with this header (session-live-pr-link).
      sessionInfo.solveProgress = { phase: event.phase, key, event, deliveredAt: new Date(now).toISOString(), header: formatSolveProgressStatus(event, { locale, now }) };
      if (verbose) console.log(`[VERBOSE] [solve-progress] ${sessionName}: ${event.phase}${event.blocker ? ` (${event.blocker})` : ''}`);
      persist();
    }
    return delivered ? message : null;
  } catch (error) {
    console.warn(`[solve-progress] Progress reporting failed for ${sessionName}: ${error?.message || error}`);
    return null;
  }
}

/**
 * One line for kill diagnostics / stop notices, from the last marker:
 * "phase watch, check #135, waiting for ci_pending: W pending …, since …, deadline …, last marker …".
 */
export function describeSolveProgressForDiagnostics(event) {
  if (!event) return null;
  const parts = [`phase \`${event.phase === 'watch' ? 'watch_until_mergeable' : event.phase}\``];
  if (event.check != null) parts.push(`check #${event.check}`);
  const blocker = [event.blocker, event.detail].filter(Boolean).join(': ');
  if (blocker) parts.push(`waiting for ${blocker}`);
  if (event.since) parts.push(`since ${event.since}`);
  if (event.deadline) parts.push(`deadline ${event.deadline}`);
  if (event.at) parts.push(`${event.phase === 'executing' ? 'last marker at' : 'last heartbeat'} ${event.at}`);
  return parts.join(', ');
}
