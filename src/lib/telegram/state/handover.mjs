import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';

// Execution IDs can be reused on recovery. Compare in the snapshot's JSON
// representation so optional fields and dates round-trip through the store.
// Volatile resource samples are re-read by the next monitor.
const transferFields = ['isolationBackend', 'sessionId', 'executionUuid', 'launchAttempt', 'launchPending', 'launchGate', 'hostHeartbeat', 'hostInterruption', 'queueItemId', 'chatId', 'messageId', 'replyToMessageId', 'businessConnectionId', 'messageThreadId', 'logPath', 'resolvedIssueUrl', 'resolvedPullRequestUrl', 'completionNotifiedAt', 'completionDelivery', 'completionRevision', 'completionRecordedFor', 'killRecoveryAttempts', 'killRecoverySessionId', 'killRecoveryLogStartBytes', 'explicitResumeLogStartBytes', 'explicitResumePending', 'recoveryLifecycle', 'memoryReports', 'memoryToolAttempts', 'memoryKillBaseline', 'githubDelivery', 'stopOutcome', 'stopPending', 'stopRequestedByUser', 'pauseState', 'paused'];
const monitorState = info => JSON.stringify(transferFields.map(field => info[field]));

// Only transfer work with a durable identity. Bare Screen sessions have no
// start-command record to distinguish a completed worker from a reused name.
export async function checkpointHandover({ busy, instanceState, sessionStore, getActiveSessions, report = () => {} }) {
  if (busy()) return false;
  try {
    if (!(await instanceState.tick({ force: true }))?.state) {
      report('Queue checkpoint unavailable');
      return false;
    }
    await sessionStore.flush();
    const entries = await sessionStore.load({ strict: true });
    const saved = new Map(entries.map(({ sessionName, sessionInfo }) => [sessionName, sessionInfo]));
    const active = getActiveSessions();
    if (busy()) return false;
    const consistent =
      instanceState.checkpointCurrent() &&
      saved.size === active.length &&
      active.every(({ sessionName, sessionInfo: info }) => {
        const record = saved.get(sessionName);
        return info.isolationBackend && info.sessionId && info.executionUuid && record && monitorState(record) === monitorState(info);
      });
    if (!consistent) report('Queue or active monitor state is missing or stale');
    return consistent;
  } catch (error) {
    report(diagnoseFailure('Handover checkpoint', error).message);
    return false;
  }
}

export function superviseController({ version, getHealth, busy, instanceState, sessionStore, getActiveSessions, stopBot, shuttingDown }) {
  const health = () => {
    if (process.connected && !shuttingDown()) process.send({ type: 'health', version, ...getHealth() });
  };
  health();
  setInterval(health, 2000).unref();
  process.on('message', async message => {
    if (message !== 'handover') return;
    let reason;
    if (
      !(await checkpointHandover({
        busy,
        instanceState,
        sessionStore,
        getActiveSessions,
        report: detail => {
          reason = detail;
        },
      })) ||
      busy()
    ) {
      if (process.connected) process.send({ type: 'busy', reason });
      return;
    }
    void stopBot('SIGTERM').finally(() => {
      if (process.connected) process.disconnect();
    });
  });
  process.once('disconnect', () => {
    if (!shuttingDown()) void stopBot('SIGTERM');
  });
}
