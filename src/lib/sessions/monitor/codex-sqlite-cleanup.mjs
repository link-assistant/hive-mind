/** Codex SQLite fork settlement for retained and launch-unobserved tasks. */
import { basename } from 'node:path';
import { readSettlement } from '../../../codex-state/settlement.mjs';
import { finishCodexTask } from '../../../codex-state/forks.mjs';
import { awaitForkRemoval, dockerForkRoot, writerMayBeAlive } from '../../docker/isolation/failed-launch-cleanup.mjs';

export async function prepareCodexForkCompletionCleanup({ action, sessionInfo, statusResult, logEvent, onFinalizing, persist, launchUnobserved = false, homeDir, verbose = false, runner = {} }) {
  if (!action?.applies || (sessionInfo?.tool && sessionInfo.tool !== 'codex')) return;
  const identity = { sessionName: action.containerName, executionUuid: sessionInfo?.executionUuid, launchAttempt: sessionInfo?.launchAttempt, endedAt: sessionInfo?.terminalObservation?.endedAt };
  const onTiming = timing => {
    if (sessionInfo?.terminalObservation) sessionInfo.terminalObservation.historyTiming = { queueMs: timing.queueMs, lockWaitMs: timing.lockWaitMs, holdMs: timing.holdMs, elapsedMs: timing.elapsedMs, outcome: timing.outcome };
    logEvent?.('session_history_finalized', { ...identity, ...timing });
  };
  const options = { homeDir, onTiming, sessionId: action.containerName, verbose: verbose || process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' };
  const root = await dockerForkRoot(options);
  if (!root) return;
  const inspect = async () => runner.inspectDockerContainerState?.(action.containerName, verbose);
  const state = await inspect().catch(() => null);
  // A stale footer or an observation timestamp alone cannot prove removal.
  action.containerRemoved = state === 'removed';
  action.deferCodexFork = () => awaitForkRemoval(options);
  action.removeCodexFork = async () => {
    // The callback can run after a long delivery wait, across a restart
    // or after another container claimed the name.
    if ((await inspect().catch(() => null)) !== 'removed' || (await writerMayBeAlive(action.containerName, runner))) return action.deferCodexFork();
    return finishCodexTask({ ...options, verifyWriter: async () => (await inspect()) === 'removed' && !(await writerMayBeAlive(action.containerName, runner, true)) });
  };
  if (launchUnobserved || !['created', 'exited', 'dead', 'removed'].includes(state)) return false;
  const owner = state === 'removed' ? undefined : { name: action.containerName, containerId: sessionInfo?.observedContainerId || statusResult?.processIds?.containerId, execution: sessionInfo?.executionUuid, state };
  const blocked = async () => (runner.forkUnused && !(await runner.forkUnused(basename(root), undefined, owner))) || (await writerMayBeAlive(action.containerName, runner));
  if (await blocked()) return false;
  const previous = await readSettlement(root);
  if (previous && (['exhausted', 'quarantined'].includes(previous.status) || previous.retryAt > Date.now())) return false;
  // Only edit the original task card. A monitor restart may repeat the
  // merge, but must never send another message or overwrite a final receipt.
  const observed = sessionInfo?.terminalObservation;
  if (observed && !observed.finalizationNotice && sessionInfo.messageId && !sessionInfo.completionNotifiedAt && !sessionInfo.completionDelivery && onFinalizing) {
    try {
      await onFinalizing('Task exited' + (Number.isInteger(observed.exitCode) ? ' with code ' + observed.exitCode : '') + (observed.endedAt ? ' at ' + observed.endedAt : '') + '. Finalizing Codex history.');
      observed.finalizationNotice = true;
      await persist?.();
    } catch {
      logEvent?.('session_finalization_edit_failed', identity);
    }
    if (await blocked()) return false;
  }
  // Merge for a potential recovery. Recheck the delta after removal, since
  // a kept container may have been started again during notification.
  if (observed) {
    observed.database = 'waiting';
    observed.waitStartedAt = Date.now();
    await persist?.();
  }
  const verifyWriter = async () => {
    if (observed && observed.database === 'waiting') {
      observed.database = 'finalizing';
      observed.waitMs = Date.now() - observed.waitStartedAt;
    }
    return (await inspect()) === state && !(await blocked());
  };
  const merged = await finishCodexTask({ ...options, retain: true, verifyWriter });
  const receipt = await readSettlement(root);
  const ready = merged && receipt?.status === 'retained' && receipt.owner === action.containerName && (await verifyWriter());
  if (observed) {
    observed.database = ready ? 'settled' : receipt?.status === 'quarantined' ? 'quarantined' : 'unconfirmed';
    if (!ready) logEvent?.('session_history_blocked', { ...identity, cause: receipt?.cause, retryAt: receipt?.retryAt });
    await persist?.();
  }
  if (!ready) {
    delete action.removeCodexFork;
    delete action.deferCodexFork;
  }
  return ready;
}
