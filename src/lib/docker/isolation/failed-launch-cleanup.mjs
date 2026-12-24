/** Only the host can mark a fork for settlement after Docker removal. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { codexStatePaths } from '../../../codex-state/shared.mjs';
import { finishCodexTask, forkPaths } from '../../../codex-state/forks.mjs';
import { recoveryBlocked } from '../../../recovery/ownership.mjs';
import { inspectDockerContainerState } from '../container-control.mjs';

const marker = '.await-removal';

export async function dockerForkRoot({ homeDir = os.homedir(), sessionId }) {
  const { sqlite } = codexStatePaths(homeDir);
  for (;;) {
    const { root } = forkPaths(sqlite, sessionId);
    const stat = await fs.lstat(root).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (stat?.isDirectory() && (await fs.realpath(root)) === root) return root;
    if (!/-resume-\d+$/u.test(sessionId)) return null;
    sessionId = sessionId.replace(/-resume-\d+$/u, '');
  }
}

export async function awaitForkRemoval(options) {
  const root = await dockerForkRoot(options);
  if (!root) return;
  await fs.writeFile(path.join(root, marker), options.sessionId, { mode: 0o600 });
  if (options.verbose) console.warn(`[codex-sqlite] ${options.sessionId} waiting for container removal`);
}

export async function writerMayBeAlive(sessionId, runner) {
  return recoveryBlocked({ sessionName: sessionId, sessionInfo: { isolationBackend: 'docker' }, runner }).catch(() => true);
}

export async function finishFailedLaunchCodexFork({ homeDir = os.homedir(), sessionId, verbose = false, inspectContainerState = inspectDockerContainerState, removeContainer, runner = {} } = {}) {
  const options = { homeDir, sessionId, verbose: verbose || process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' };
  const state = await inspectContainerState(sessionId, verbose).catch(() => null);
  const stopped = ['created', 'exited', 'dead'].includes(state);
  if ((stopped || state === 'removed') && !(await writerMayBeAlive(sessionId, runner))) {
    // This launch failed behind the start gate. Non-forced removal also
    // guards against a concurrent restart between inspection and cleanup.
    if (state === 'removed' || (await removeContainer?.(sessionId, verbose, { force: false }).catch(() => null))?.success) return finishCodexTask(options);
  }
  await awaitForkRemoval(options);
  return false;
}

// A failed launch leaves the session list immediately. Persist just the
// mount's owner so a later poll (including after restart) can settle it.
let polling = false;
export async function settleRemovedForks({ homeDir = os.homedir(), verbose, runnerProvider }) {
  if (polling) return;
  polling = true;
  try {
    const directory = codexStatePaths(homeDir).sqlite + '-forks';
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(directory, entry.name, marker);
      try {
        const sessionId = await fs.readFile(file, 'utf8');
        if ((await dockerForkRoot({ homeDir, sessionId })) !== path.dirname(file)) continue;
        const runner = await runnerProvider();
        if ((await runner.inspectDockerContainerState?.(sessionId, verbose)) !== 'removed' || (await writerMayBeAlive(sessionId, runner))) continue;
        // A failed merge needs operator repair. Never loop on it every poll.
        await fs.unlink(file);
        await finishCodexTask({ homeDir, sessionId, verbose: verbose || process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' });
      } catch (error) {
        if (error.code !== 'ENOENT') console.warn('[codex-sqlite] Fork cleanup deferred:', error.message);
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[codex-sqlite] Cannot inspect retained forks:', error.message);
  } finally {
    polling = false;
  }
}
