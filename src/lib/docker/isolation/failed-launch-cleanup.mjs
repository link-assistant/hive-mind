import { writerGeneration } from '../../../codex-state/writer.mjs';
import { readSettlement, settle, settlementDue } from '../../../codex-state/settlement.mjs';
/** Only the host can mark a fork for settlement after Docker removal. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { codexStatePaths } from '../../../codex-state/shared.mjs';
import { finishCodexTask, forkPaths, mergeTaskDatabases } from '../../../codex-state/forks.mjs';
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

export async function writerMayBeAlive(sessionId, runner, checkMounts = false) {
  if (checkMounts && runner?.forkUnused && !(await runner.forkUnused(sessionId.replace(/(?:-resume-\d+)+$/, '')))) return true;
  if (!runner?.listRunningDockerNames) return true;
  return recoveryBlocked({ sessionName: sessionId, sessionInfo: { isolationBackend: 'docker' }, runner }).catch(() => true);
}

export async function finishFailedLaunchCodexFork({ homeDir = os.homedir(), sessionId, verbose = false, inspectContainerState = inspectDockerContainerState, removeContainer, runner = {} } = {}) {
  const options = { homeDir, sessionId, verbose: verbose || process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' };
  const state = await inspectContainerState(sessionId, verbose).catch(() => null);
  const stopped = ['created', 'exited', 'dead'].includes(state);
  if ((stopped || state === 'removed') && !(await writerMayBeAlive(sessionId, runner))) {
    // This launch failed behind the start gate. Non-forced removal also
    // guards against a concurrent restart between inspection and cleanup.
    if (state === 'removed' || (await removeContainer?.(sessionId, verbose, { force: false }).catch(() => null))?.success) return finishCodexTask({ ...options, verifyWriter: async () => !(await writerMayBeAlive(sessionId, runner, true)) && (!runner.forkUnused || (await inspectContainerState(sessionId, verbose)) === 'removed') });
  }
  await awaitForkRemoval(options);
  return false;
}

// Pre-journal releases left base/work behind after a failed merge. Never
// infer ownership from age or absence by name alone. A stopped container
// can still resume, so require removal by both name and immutable ID.
async function reconcileLegacy({ homeDir, sessionId, root, runner, verbose, record, matches }) {
  if (sessionId.startsWith('local-') || !runner.querySessionStatus || !runner.listRunningDockerNames || !runner.inspectDockerContainerState) return;
  const original = await fs.lstat(root);
  const identify = async () => {
    const status = await runner.querySessionStatus(sessionId, verbose);
    const id = status?.processIds?.containerId;
    if (!status?.exists || status.queryError || status.isolation !== 'docker' || status.sessionName !== sessionId || !status.uuid || !/^[a-f0-9]{64}$/u.test(id)) return;
    if (!['executed', 'completed', 'failed', 'killed', 'terminated', 'canceled', 'cancelled'].includes(status.status)) return;
    if ((await runner.inspectDockerContainerState(sessionId, verbose)) !== 'removed' || (await runner.inspectDockerContainerState(id, verbose)) !== 'removed' || (await writerMayBeAlive(sessionId, runner, true))) return;
    return status.uuid + '/' + id;
  };
  const identity = await identify();
  if (!identity || (record && record.legacyIdentity !== identity)) return;
  const verifyWriter = async fork => (await matches(fork)) && fork.dev === original.dev && fork.ino === original.ino && (await identify()) === identity;
  await settle(root, sessionId, 'docker', () => mergeTaskDatabases({ sqlite: codexStatePaths(homeDir).sqlite, sessionId, verbose, verifyWriter }), identity);
}

// A failed launch leaves the session list immediately. Persist just the
// mount's owner so a later poll (including after restart) can settle it.
let polling = false;
let cursor = '';
export async function settleRemovedForks({ homeDir = os.homedir(), verbose, runnerProvider, tracked, selected, identities, limit = 8, now = Date.now }) {
  if (polling) return;
  polling = true;
  try {
    const directory = codexStatePaths(homeDir).sqlite + '-forks';
    const entries = (await fs.readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory() && (!selected || selected.has(entry.name))).sort((a, b) => a.name.localeCompare(b.name));
    const next = entries.findIndex(entry => entry.name.localeCompare(cursor) > 0);
    const start = next < 0 ? 0 : next;
    for (const entry of [...entries.slice(start), ...entries.slice(0, start)].slice(0, limit)) {
      cursor = entry.name;
      const file = path.join(directory, entry.name, marker);
      try {
        const root = path.dirname(file);
        if ((await fs.realpath(root)) !== root) continue;
        const identity = identities?.get(entry.name);
        const matches = async current => !identities || (identity && identity.ino === current.ino && identity.dev === current.dev && identity.writer === (await writerGeneration(root)));
        if (identities && !(await matches(await fs.lstat(root)))) continue;
        const record = await readSettlement(root);
        if (!(await settlementDue(root, record, now()))) continue;
        if (record?.kind === 'local') {
          if (record.status === 'retained' || record.owner !== entry.name || !/^local-[a-f0-9-]{36}$/u.test(record.owner)) continue;
          await settle(root, record.owner, 'local', () => mergeTaskDatabases({ sqlite: codexStatePaths(homeDir).sqlite, sessionId: record.owner, verbose, verifyWriter: matches }));
          continue;
        }
        const sessionId =
          record?.owner ??
          (await fs.readFile(file, 'utf8').catch(error => {
            if (error.code !== 'ENOENT') throw error;
            return null;
          }));
        if (sessionId === null || record?.legacyIdentity) {
          if (record && (record.owner !== entry.name || record.status === 'retained')) continue;
          if (tracked?.has(entry.name) || entry.name.startsWith('local-') || (await dockerForkRoot({ homeDir, sessionId: entry.name })) !== root) continue;
          await reconcileLegacy({ homeDir, sessionId: entry.name, root, runner: await runnerProvider(), verbose, record, matches });
          continue;
        }
        if ((await dockerForkRoot({ homeDir, sessionId })) !== path.dirname(file)) continue;
        const runner = await runnerProvider();
        if ((await runner.inspectDockerContainerState?.(sessionId, verbose)) !== 'removed' || (await writerMayBeAlive(sessionId, runner))) continue;
        // Keep the marker until verified publication. Transient failures
        // persist their retry deadline and attempt count across restarts.
        await finishCodexTask({ homeDir, sessionId, verifyWriter: async current => (await matches(current)) && (await runner.inspectDockerContainerState?.(sessionId, verbose)) === 'removed' && !(await writerMayBeAlive(sessionId, runner, true)), verbose: verbose || process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' });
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
