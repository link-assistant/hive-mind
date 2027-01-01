import { infrastructureCause, hasMainOom } from '../../../recovery/oom.mjs';
import { stoppedAttempt } from '../../cli/tasks/failure-signature.mjs';
import { editTaskStatus } from '../../telegram/messages/task-status.mjs';
import { buildSessionNotificationOptions, deliverProgress } from '../delivery.mjs';
import { finishDescription } from '../finish-evidence.mjs';
import { pendingCompletion } from './launch-state.mjs';
import { verifiedRecoveryActivity } from '../worker-progress.mjs';

export function sessionPhases(sessions, now = Date.now()) {
  const counts = { tracked: 0, running: 0, launching: 0, paused: 0, held: 0, waitingForDatabase: 0, finalizing: 0, recovering: 0, finished: 0, verifiedResumed: 0 };
  for (const info of sessions) {
    counts.tracked++;
    const recovery = info.recoveryLifecycle;
    if (info.stopPending) counts.held++;
    else if (info.explicitResumePending || (info.recoveryWait && !info.stopRequestedByUser)) counts.recovering++;
    else if (info.retainedForResume) counts.finished++;
    else if (info.terminalObservation?.database === 'waiting') counts.waitingForDatabase++;
    else if (info.terminalObservation || pendingCompletion(info)) counts.finalizing++;
    else if (info.paused) counts.paused++;
    else if (info.stopRequestedByUser) counts.held++;
    else if (info.launchPending || info.launchOwned) counts.launching++;
    else if (recovery?.kind === 'container' || info.capacityUnpausedAt) {
      if (verifiedRecoveryActivity(info, now)) {
        counts.running++;
        counts.verifiedResumed++;
      } else counts.recovering++;
    } else counts.running++;
  }
  return counts;
}

export async function warnInterruption({ bot, sessionName, sessionInfo: info, statusResult, verbose, persist, logEvent, now = Date.now }) {
  const observed = info.terminalObservation;
  if (!observed || observed.finalizationNotice || !info.messageId || info.isolationBackend !== 'docker' || info.stopPending || info.stopRequestedByUser || stoppedAttempt(statusResult) || info.completionDelivery || info.completionNotifiedAt || info.recoveryWait || info.retainedForResume) return;
  const status = { ...statusResult, exitCode: observed.exitCode };
  // Docker's sticky flag may describe a child killed earlier in the same
  // container. Leave that case to the final diagnosis and PR state check.
  const newOom = status.oomKilled === true && (!info.oomEventObservedAt || status.oomAtExit === true || observed.warning?.cause === 'out of memory');
  const cause = infrastructureCause(status) || (observed.exitCode === 137 && (hasMainOom(status) || newOom) ? 'out of memory' : null);
  if (!cause) return;
  const notice = (observed.warning ??= { cause, state: 'pending', requestedAt: now() });
  if ((await persist()) === false) logEvent('session_interruption_persistence_failed', { sessionName });
  const text = '⚠️ Worker interrupted (' + cause + ', exit ' + observed.exitCode + '). ' + finishDescription({ ...status, worker: info.worker }) + '. Checking history and recovery eligibility. No restart confirmed.';
  const accepted = await deliverProgress(info, now(), () => editTaskStatus(bot.telegram, info.chatId, info.messageId, undefined, text, buildSessionNotificationOptions(info, verbose)));
  if (accepted) {
    notice.state = 'confirmed';
    notice.confirmedAt = now();
    notice.latencyMs = notice.confirmedAt - observed.detectedAtMs;
    observed.finalizationNotice = true;
  }
  logEvent('session_interruption_edit', { sessionName, executionUuid: info.executionUuid, launchAttempt: info.launchAttempt, ...notice });
  await persist();
}
