/** Codex SQLite fork settlement for retained and launch-unobserved tasks. */
import { finishCodexTask } from '../../../codex-state/forks.mjs';
import { awaitForkRemoval, dockerForkRoot, writerMayBeAlive } from '../../docker/isolation/failed-launch-cleanup.mjs';

export async function prepareCodexForkCompletionCleanup({ action, sessionInfo, logEvent, launchUnobserved = false, homeDir, verbose = false, runner = {} }) {
  if (!action?.applies || (sessionInfo?.tool && sessionInfo.tool !== 'codex')) return;
  const identity = { sessionName: action.containerName, executionUuid: sessionInfo?.executionUuid, launchAttempt: sessionInfo?.launchAttempt, attempt: sessionInfo?.terminalObservation?.identity };
  const onTiming = timing => logEvent?.('session_history_finalized', { ...identity, ...timing });
  const options = { homeDir, onTiming, sessionId: action.containerName, verbose: verbose || process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' };
  if (!(await dockerForkRoot(options))) return;
  const inspect = async () => runner.inspectDockerContainerState?.(action.containerName, verbose);
  const state = await inspect().catch(() => null);
  // A stale footer or an observation timestamp alone cannot prove removal.
  action.containerRemoved = state === 'removed';
  action.deferCodexFork = () => awaitForkRemoval(options);
  action.removeCodexFork = async () => {
    // The callback can run after a long delivery wait, across a restart
    // or after another container claimed the name.
    if ((await inspect().catch(() => null)) !== 'removed' || (await writerMayBeAlive(action.containerName, runner))) return action.deferCodexFork();
    return finishCodexTask(options);
  };
  if (launchUnobserved || action.containerRemoved || !['created', 'exited', 'dead'].includes(state)) return;
  if (await writerMayBeAlive(action.containerName, runner)) return;
  // Merge for a potential recovery. Recheck the delta after removal, since
  // a kept container may have been started again during notification.
  if (!(await finishCodexTask({ ...options, retain: true }))) {
    delete action.removeCodexFork;
    delete action.deferCodexFork;
  }
}
