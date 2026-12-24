/** Codex SQLite fork settlement for retained, paused, and launch-unobserved tasks. */
import os from 'node:os';
import { finishCodexTask } from '../../../codex-state/forks.mjs';

export async function settleRemovedRetainedCodexFork({ sessionInfo, containerName, homeDir, verbose = false }) {
  if (sessionInfo?.tool && sessionInfo.tool !== 'codex') return false;
  return finishCodexTask({ homeDir: homeDir || os.homedir(), sessionId: containerName, verbose });
}

export async function prepareCodexForkCompletionCleanup({ action, sessionInfo, launchUnobserved = false, homeDir, verbose = false }) {
  if (!action?.applies || (sessionInfo?.tool && sessionInfo.tool !== 'codex')) return;
  const debug = verbose || process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1';
  const options = { homeDir: homeDir || os.homedir(), sessionId: action.containerName, verbose: debug };
  if (!launchUnobserved) {
    await finishCodexTask({
      ...options,
      deferCleanup: cleanup => {
        action.removeCodexFork = cleanup;
      },
    });
    return;
  }
  // Never merge before a launch-unobserved writer is proven gone. Wait for
  // the container-removal step, or for the removal that already happened.
  if (action.containerRemoved || action.shouldRemove) action.removeCodexFork = () => finishCodexTask(options);
}
