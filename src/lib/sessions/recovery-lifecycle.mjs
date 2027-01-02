import { latestWorker, WORKER_MARKER, formatWorker, workerStatus, verifiedRecoveryActivity } from './worker-progress.mjs';
import { normalizeLauncherEvidence } from '../runtime/child-exit.mjs';
/** Recovery lifecycle shared by the monitor and in-process retries (#2498). */
import { reconcileToolMemory, publishMemoryReports } from './memory-report.mjs';
import { sessionLogStartBytes } from './recovery-footer.mjs';
import fs from 'node:fs/promises';
import { readLogTailText } from '../logging/bounded-read.mjs';
import { sendRecoveryNotice } from './recovery-notice.mjs';
import { buildSessionNotificationOptions, deliverProgress } from './delivery.mjs';
import { editTaskStatus } from '../telegram/messages/task-status.mjs';
import { escapeMarkdown } from '../telegram/messages/telegram-markdown.mjs';
import { RECOVERY_LIFECYCLE_MARKER } from '../github/comments/tool-comments.mjs';
import { getSessionIssueContext } from './live-pr-link.mjs';

export const RECOVERY_HEARTBEAT_MS = 5 * 60 * 1000;
export const RECOVERY_LOG_MARKER = '[HIVE-MIND RECOVERY]';

export function recoveryLogLine(event) {
  return `${RECOVERY_LOG_MARKER} ${JSON.stringify({ ...event, at: event.at || new Date().toISOString() })}`;
}

export function parseRecoveryLogEvent(text) {
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^(?:\d{4}-\d\d-\d\dT[\d:.]+Z )?(?:\[[^\]]*\] )*\[HIVE-MIND RECOVERY\] (\{.*\})\r?$/.exec(lines[i]);
    if (!match) continue;
    try {
      const event = JSON.parse(match[1]);
      if (event.kind === 'tool' && Number.isSafeInteger(event.attempt) && event.attempt > 0 && ['waiting', 'launching', 'running', 'completed', 'failed', 'cancelled'].includes(event.phase) && Number.isFinite(Date.parse(event.at))) return event;
    } catch {
      // Tool output may contain malformed or quoted markers.
    }
  }
  return null;
}

/** @telegram-markdown Telegram legacy-Markdown text (issue #3505). */
export function formatRecoveryLifecycle({ worker = null, executing = false, phase, attempt = null, sessionName = null, executionUuid = null, at, startedAt = null, lastOutputAt = null, logAvailable = false, delayMs = null, exitCode = null, reason = null, nextSession = null, kind = 'container', outerTerminal = false } = {}) {
  const titles = { superseded: '⚠️ Recovery attempt superseded', waiting: '⏳ Recovery scheduled', launching: '🔄 Recovery attempt launching — outcome pending', running: '🔄 Recovery attempt under monitoring — outcome pending', completed: '✅ Recovery attempt completed successfully', failed: '❌ Recovery attempt failed', stopped: '🛑 Recovery stopped by user', cancelled: '✅ Recovery cancelled — work already complete', unknown: '⚠️ Recovery session stopped — outcome unknown' };
  const title = phase === 'launching' && nextSession ? '🔄 Recovery launch accepted — outcome pending' : titles[phase] || titles.running;
  const prefix = ['waiting', 'launching', 'running'].includes(phase) ? 'Recovering... ' : '';
  const lines = [executing ? '▶️ Executing · worker activity confirmed' : `${prefix}${title}${attempt && (!worker || kind === 'tool') ? ` (attempt ${attempt})` : ''}`, `Updated: ${escapeMarkdown(at)}`];
  if (worker && kind === 'container') lines.push('Attempt ' + (attempt + 1) + ' · recovery ' + attempt);
  if (startedAt) lines.push(`Attempt started: ${escapeMarkdown(startedAt)}`);
  if (['waiting', 'launching'].includes(phase)) {
    sessionName = nextSession;
    if (!nextSession) executionUuid = null;
  }
  if (sessionName) lines.push(`Recovery session: ${escapeMarkdown(sessionName)}`);
  if (executionUuid && executionUuid !== sessionName) lines.push(`Execution / log: ${escapeMarkdown(executionUuid)}`);
  if (delayMs !== null) lines.push(`Waiting ${Math.round(delayMs / 1000)} seconds before launch.`);
  if (worker) lines.push(formatWorker(worker, Date.parse(at), phase === 'running'));
  if (phase === 'running' && !worker) {
    lines.push(lastOutputAt ? `Execution log output observed at ${escapeMarkdown(lastOutputAt)}. Output alone does not establish commits or task progress.` : logAvailable ? 'No new execution output has been observed since monitoring this attempt began.' : 'The execution log is unavailable; activity cannot be confirmed.');
    lines.push('No terminal outcome is confirmed. A quiet run may still be working or stalled.');
  }
  if (exitCode !== null) lines.push(`This attempt exited with code ${exitCode}.`);
  if (reason) lines.push(`Reason: ${escapeMarkdown(String(reason).slice(0, 500))}`);
  if (phase === 'cancelled') lines.push('No recovery attempt was launched.');
  if (nextSession && phase !== 'launching') lines.push(`A further recovery was launched as ${escapeMarkdown(nextSession)}; its outcome is pending.`);
  else if (['failed', 'stopped'].includes(phase) && kind === 'container') lines.push('This attempt has stopped. No replacement session was launched.');
  if (kind === 'tool' && ['completed', 'failed'].includes(phase)) lines.push(outerTerminal ? 'This is the final outcome of the enclosing solve run.' : 'This is the AI tool attempt result; the enclosing solve run is still under monitoring and reports its own final outcome.');
  return lines.join('\n');
}

/** Best-effort reporting never changes a task's execution or outcome. */
export async function reportRecoveryLifecycle({ bot, sessionName, sessionInfo, statusResult = null, running = true, exitCode = null, nextSession = null, executionUuid = null, phase = null, stage = null, attempt = null, delayMs = null, reason = null, pullRequestUrl = null, lookupPullRequest = null, options = {}, verbose = false, persist = () => {}, logEvent = () => {} } = {}) {
  try {
    const now = options.recoveryNow ? options.recoveryNow() : Date.now();
    const at = new Date(now).toISOString();
    const logPath = statusResult?.logPath || sessionInfo?.logPath || null;
    let state = sessionInfo.recoveryLifecycle;
    if (attempt && state?.kind === 'container' && (state.attempt > attempt || (state.attempt === attempt && state.outerTerminal && running))) return null;
    if (phase && attempt && (state?.kind !== 'container' || state?.attempt !== attempt)) state = { kind: 'container', attempt, startedAt: at, lastReportedMs: 0 };
    // Nested tool retries have their own PR comments. Keep the enclosing
    // container's identity for its heartbeats and final result.
    const tail = await readLogTailText(logPath, { maxBytes: 32768, minByteOffset: sessionLogStartBytes(sessionInfo) });
    if (tail?.includes('Development log evidence pending retrieval.') && !sessionInfo.evidencePending) {
      sessionInfo.evidencePending = true;
      persist();
    }
    const sample = latestWorker(tail, sessionInfo, now);
    if (sample && (sample.at !== sessionInfo.worker?.at || sample.activity !== sessionInfo.worker?.activity)) {
      sessionInfo.worker = sample;
      if (sample.ahead > 0) sessionInfo.retainedHead = sample.local;
      else if (sample.local && sample.local === sample.pushed) delete sessionInfo.retainedHead;
      if (!state) persist();
    }
    const worker = phase || nextSession ? null : sample;
    const observed = phase || state?.manager || sessionInfo.killRecoveryResumed ? null : parseRecoveryLogEvent(tail);
    const event = sessionInfo.capacityUnpausedAt && Date.parse(observed?.at) < Date.parse(sessionInfo.capacityUnpausedAt) ? null : observed;
    if (event && (!state || state.kind !== 'tool' || event.attempt !== state.attempt)) state = { kind: 'tool', attempt: event.attempt, startedAt: event.startedAt || event.at, commentUrl: event.commentUrl, lastReportedMs: 0 };
    if (!state && (sessionInfo.killRecoveryResumed || phase)) state = { kind: 'container', attempt: sessionInfo.killRecoveryAttempts || 1, startedAt: sessionInfo.killRecoveryStartedAt || new Date(sessionInfo.startTime).toISOString(), lastReportedMs: 0, lastBytes: sessionInfo.killRecoveryLogStartBytes ?? null };
    if (!state) return null;
    if (event) state.lastToolEvent = { restart: event.restart, phase: event.phase, exitCode: event.exitCode ?? null, reason: event.reason ? String(event.reason).slice(0, 500) : null };
    // Later solve output can move the tool result outside our bounded tail.
    const toolEvent = event || (state.kind === 'tool' ? state.lastToolEvent : null);
    const stat = logPath ? await fs.stat(logPath).catch(() => null) : null;
    if (stat && Number.isFinite(state.lastBytes) && stat.size > state.lastBytes) {
      const added = await readLogTailText(logPath, { maxBytes: 32768, minByteOffset: state.lastBytes });
      // Our own heartbeats prove the retry is pending, not agent activity.
      if (added.split('\n').some(line => line.trim() && !line.includes(RECOVERY_LOG_MARKER) && !line.includes(WORKER_MARKER))) state.lastOutputAt = new Date(stat.mtimeMs).toISOString();
    }
    if (stat) state.lastBytes = stat.size;
    const eventPhase = toolEvent?.phase === 'launching' ? 'running' : toolEvent?.phase;
    const nextPhase = phase || (nextSession ? 'launching' : !running ? (sessionInfo.stopRequestedByUser ? 'stopped' : toolEvent?.phase === 'cancelled' ? 'cancelled' : exitCode === null ? 'unknown' : exitCode === 0 ? 'completed' : 'failed') : eventPhase || 'running');
    const executing = nextPhase === 'running' && Boolean(worker) && !worker.wait && now - Date.parse(worker.activity) < 600000 && verifiedRecoveryActivity({ ...sessionInfo, recoveryLifecycle: state }, now);
    const signature = worker ? JSON.stringify([executing, worker.id, worker.local, worker.pushed, worker.ci, worker.run, worker.wake, workerStatus(worker, now)]) : undefined;
    const changed = signature !== state.workerSignature || Boolean(nextSession) || state.phase !== nextPhase || state.outerTerminal !== !running || (reason && state.reason !== reason);
    const due = !state.lastReportedMs || now - state.lastReportedMs >= RECOVERY_HEARTBEAT_MS;
    const terminal = ['completed', 'failed', 'stopped', 'unknown', 'cancelled', 'superseded'].includes(nextPhase);
    sessionInfo.recoveryLifecycle = state;
    if (!state.pendingPhase && !changed && (!due || (terminal && !running))) {
      persist();
      return null;
    }
    const launcher = normalizeLauncherEvidence({ ...statusResult, exitCode: exitCode ?? statusResult?.exitCode });
    const report = { ...state, executing, ...(worker && { worker }), ...(launcher.launcherMemoryHint && { launcherMemoryHint: launcher.launcherMemoryHint }), phase: nextPhase, ...(stage ? { stage } : {}), outerTerminal: !running, at, sessionName, previousSession: sessionInfo.killRecoveryOfSession || null, executionUuid: nextSession ? executionUuid : sessionInfo.executionUuid || statusResult?.uuid || null, logAvailable: Boolean(stat), delayMs, exitCode: !running ? exitCode : (toolEvent?.exitCode ?? null), reason: reason || toolEvent?.reason || launcher.exitReason || null, nextSession };
    const restart = toolEvent?.restart || sessionInfo.recoveryContext?.restart;
    const current = [restart, formatRecoveryLifecycle(report), reason === sessionInfo.recoveryContext?.note ? null : sessionInfo.recoveryContext?.note].filter(Boolean).join('\n\n');
    const diagnostics = sessionInfo.recoveryContext?.diagnostics;
    const text = diagnostics ? current + '\n\nPrevious attempt\n' + diagnostics : current;
    // A failed launch has no process exit. Never let a notification outage
    // cause the prior session's exit code to replace this terminal event.
    if (!running) Object.assign(state, { phase: nextPhase, outerTerminal: true, exitCode: report.exitCode, reason });
    // Preserve the pending phase before any network operation.
    // A verbose child can push every progress marker out of the log tail.
    if (running) {
      state.pendingPhase = nextPhase;
      state.pendingSince ||= now;
      await persist();
    }
    // Count the confirmed GitHub effect independently of the observation.
    if (logPath) await fs.appendFile(logPath, `\n${recoveryLogLine({ ...report, kind: 'container' })}\n`).catch(error => console.warn(`[session-recovery] Could not append lifecycle report: ${error?.message || error}`));
    let pr = pullRequestUrl || sessionInfo.resolvedPullRequestUrl || (sessionInfo.urlContext?.type === 'pull' ? sessionInfo.urlContext.normalized || sessionInfo.url : null);
    const localOnly = state.manager || state.kind === 'unpause';
    if (!pr && !localOnly && lookupPullRequest) {
      pr = await lookupPullRequest().catch(() => null);
      if (pr) sessionInfo.resolvedPullRequestUrl = pr;
    }
    // Issue #2630: without a pull request, a recovery that could not start (or
    // fell back) is still said on the issue the task was started from, and
    // that comment keeps being updated; routine progress stays on Telegram.
    // Issue #3469: for `/fix`, the issue it created.
    const issueUrl = sessionInfo.urlContext?.type === 'issue' ? sessionInfo.urlContext.normalized || sessionInfo.url || null : getSessionIssueContext(sessionInfo)?.normalized || null;
    if (!pr && issueUrl && (reason || nextPhase === 'failed' || /\/issues\/\d+#issuecomment-\d+$/.test(state.commentUrl || ''))) pr = issueUrl;
    let githubDelivered = !pr || localOnly;
    if (reconcileToolMemory(sessionInfo, event)) {
      persist();
      await publishMemoryReports(sessionInfo, { ...options, pullRequestUrl: pullRequestUrl || sessionInfo.resolvedPullRequestUrl, persist, verbose });
    }
    const memory = sessionInfo.recoveryContext?.infrastructure ? null : sessionInfo.memoryReports?.at(-1);
    if (worker && memory?.startedAt && !memory.outcome) {
      memory.worker = worker;
      memory.workerUpdated = at;
      memory.pending = true;
    }
    if (memory) githubDelivered = true;
    const actions = [];
    if (pr && !memory && !localOnly) {
      if (state.commentUrl && !state.commentUrl.startsWith(pr + '#')) state.commentUrl = null;
      githubDelivered = await sendRecoveryNotice(sessionInfo, { state, target: pr, onAction: action => actions.push(action), body: `${RECOVERY_LIFECYCLE_MARKER}\n${text}`, persist, runCommand: options.runCommand, verbose });
    }
    logEvent('session_recovery_lifecycle', { ...report, ...(actions.length && { githubActions: actions }) });
    // Keep the full interrupted-run evidence on the PR. The task card has
    // one budget and already contains the current attempt's diagnostics.
    const previous = diagnostics?.split('\n', 1)[0];
    const summary = previous ? current + '\n\nPrevious attempt · ' + previous : current;
    let telegramDelivered = !running || !bot?.telegram;
    // Terminal reports are appended to the normal completion message by the
    // caller. Active reports keep updating the original Telegram task reply.
    if (running && bot?.telegram) {
      telegramDelivered = await deliverProgress(sessionInfo, now, async () => {
        const message = `${summary}\n\n${sessionInfo.infoBlock || ''}`;
        const notificationOptions = { parse_mode: 'Markdown', locale: sessionInfo.locale, ...buildSessionNotificationOptions(sessionInfo, verbose) };
        await editTaskStatus(bot.telegram, sessionInfo.chatId, sessionInfo.messageId, undefined, message, notificationOptions);
      });
    }
    // A failed publication is retried next tick; a bot restart retains the
    // comment handle and throttle, so it does not create another heartbeat.
    if (githubDelivered && telegramDelivered) {
      if (running && bot?.telegram) state.lastEdit = { messageId: sessionInfo.messageId, phase: nextPhase, at };
      delete state.pendingPhase;
      delete state.pendingSince;
      state.workerSignature = signature;
      state.lastReportedMs = now;
      state.phase = nextPhase;
      state.outerTerminal = !running;
      state.exitCode = report.exitCode;
      state.reason = reason;
      // Hand an ordinary task back to its regular progress reporter only
      // after the verified activity update has reached the original card.
      if (state.kind === 'unpause' && executing && state.lastEdit && sessionInfo.recoveryLifecycle === state) delete sessionInfo.recoveryLifecycle;
    }
    persist();
    return summary;
  } catch (error) {
    console.warn(`[session-recovery] Lifecycle reporting failed for ${sessionName}: ${error?.message || error}`);
    return null;
  }
}

/** Used before launch so a delayed recovery is visible on both surfaces. */
export function recoveryLifecycleCallback({ infrastructure, interruptedLog, previousExitCode, previousCause, diagnostics, ...context }) {
  const { sessionInfo } = context;
  return async event => {
    if (event.phase === 'waiting' && event.delayMs != null) {
      // Close the old attempt before waiting replaces its identity and PR card.
      // A refused start can retry under the same budget slot.
      if ((sessionInfo.killRecoveryResumed || sessionInfo.recoveryLifecycle?.kind === 'tool') && !sessionInfo.recoveryLifecycle?.outerTerminal) {
        await reportRecoveryLifecycle({ ...context, phase: 'superseded', running: false, exitCode: previousExitCode, reason: [previousCause, 'Scheduling recovery attempt ' + event.attempt].filter(Boolean).join('. ') });
        sessionInfo.recoveryLifecycle = null;
      }
      sessionInfo.recoveryContext = { diagnostics, interruptedLog, ...(infrastructure && { infrastructure }) };
    }
    if (event.phase === 'failed' || event.phase === 'stopped') event = { ...event, running: false };
    return reportRecoveryLifecycle({ ...context, ...event });
  };
}
