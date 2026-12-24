/** Settle a Codex SQLite fork after a launch failed, only once its writer stopped. */
import os from 'node:os';
import { finishCodexTask } from '../../../codex-state/forks.mjs';
import { inspectDockerContainerState } from '../container-control.mjs';

const STOPPED_DOCKER_STATES = new Set(['created', 'exited', 'dead', 'removed']);

export async function finishFailedLaunchCodexFork({ homeDir = os.homedir(), sessionId, verbose = false, inspectContainerState = inspectDockerContainerState } = {}) {
  const containerState = await inspectContainerState(sessionId, verbose).catch(() => null);
  if (!STOPPED_DOCKER_STATES.has(containerState)) return false;
  return finishCodexTask({ homeDir, sessionId, verbose });
}
