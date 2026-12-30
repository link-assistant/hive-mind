import { retryRecoveryNotices } from '../recovery-notice.mjs';
import { publishMemoryReports } from '../memory-report.mjs';
import { finishMemoryTrace } from './memory-trace.mjs';
import { reconcileStop } from '../stop-outcome.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';

// A terminal notification must never become a runnable task. Use a separate
// store so even an older controller cannot accidentally restore it as work.
export function remainingDelivery(info) {
  if (!info || info.killRecoverySessionId) return;
  const memory = info.memoryReports?.some(item => item.pending || (!item.suppressed && (!item.warningUrl || (item.startedAt && !item.startUrl))));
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
          if ((await publishMemoryReports(info, settings)) && (await finishMemoryTrace(info, settings))) delete info.memoryReports;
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
