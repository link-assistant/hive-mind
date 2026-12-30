import { retryRecoveryNotices } from '../recovery-notice.mjs';
import { publishMemoryReports } from '../memory-report.mjs';
import { finishMemoryTrace } from './memory-trace.mjs';
import { reconcileStop } from '../stop-outcome.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';

export function pendingMemoryDelivery(info) {
  return info.memoryReports?.some(item => !item.suppressed && (item.pending || item.attachment === 'pending' || !item.warningUrl || (item.startedAt && !item.startUrl)));
}

// Terminal tasks may own a frozen range, never a fresh read from a reused path.
export async function deliverTerminalMemory(info, settings) {
  for (const item of info.memoryReports) {
    if (!item.suppressed && item.attachment === 'pending' && !item.range) item.attachment = 'unavailable';
  }
  if (!(await publishMemoryReports(info, settings))) return false;
  if (!(await finishMemoryTrace(info, settings))) return false;
  return !pendingMemoryDelivery(info);
}

// A terminal notification must never become a runnable task. Use a separate
// store so even an older controller cannot accidentally restore it as work.
export function remainingDelivery(info) {
  if (!info || info.killRecoverySessionId) return;
  const memory = pendingMemoryDelivery(info);
  const merge = info.stopOutcome && !info.stopOutcome.delivered;
  if (!memory && !merge && !info.recoveryNotices?.length) return;
  const fields = ['recoveryNotices', 'replyToMessageId', 'launchAttempt', 'businessConnectionId', 'command', 'messageThreadId', 'logPath', 'killRecoveryLogStartBytes', 'explicitResumeLogStartBytes', 'sessionId', 'executionUuid', 'rootSessionName', 'resolvedIssueUrl', 'resolvedPullRequestUrl', 'urlContext', 'url', 'tool', 'chatId', 'messageId', 'locale', 'completionExitCode'];
  const record = Object.fromEntries(fields.map(key => [key, info[key]]));
  if (info.livePullRequest?.shownUrl) record.livePullRequest = { shownUrl: info.livePullRequest.shownUrl };
  if (info.fixProgress?.issueUrl) record.fixProgress = { issueUrl: info.fixProgress.issueUrl };
  if (memory) record.memoryReports = info.memoryReports;
  if (merge) record.stopOutcome = info.stopOutcome;
  return record;
}

const busy = new WeakSet();
export async function reconcileDeliveries(store, { resolveTarget, stopOptions, options = {}, onError, active = () => false }) {
  if (!store || busy.has(store)) return;
  busy.add(store);
  try {
    for (const { sessionName, sessionInfo: info } of await store.load({ strict: true })) {
      if (active(sessionName)) continue;
      const persist = () => store.persist(sessionName, info, { confirm: true });
      try {
        if (info.recoveryNotices?.length) {
          await retryRecoveryNotices(info, { ...options, persist });
          if (!remainingDelivery(info)) {
            store.remove(sessionName);
            continue;
          }
          if (!info.memoryReports && !info.stopOutcome) continue;
        }
        const target = info.resolvedPullRequestUrl || (await resolveTarget(info));
        if (!target) continue;
        info.resolvedPullRequestUrl = target;
        if (info.memoryReports) {
          const settings = { ...options, pullRequestUrl: target, persist };
          if (await deliverTerminalMemory(info, settings)) delete info.memoryReports;
        }
        if (info.stopOutcome) await reconcileStop(info, { ...stopOptions(sessionName, info), persist });
        if (remainingDelivery(info)) await persist();
        else store.remove(sessionName);
      } catch (error) {
        onError(diagnoseFailure('Deferred task notification', error));
      }
    }
  } finally {
    busy.delete(store);
  }
}
