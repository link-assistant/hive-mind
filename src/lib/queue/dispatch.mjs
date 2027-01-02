// Across Telegram, recovery and manager processes. The lock is held only by
// launchers. Intake, status and stop never join this queue.
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { withStateLock } from '../runtime/state-lock.mjs';
import { codexStatePaths } from '../../codex-state/shared.mjs';
import { historyBusy } from '../../codex-state/maintenance/queue.mjs';
import { readSettlement } from '../../codex-state/settlement.mjs';
import { readState, saveState } from '../../pressure/state.mjs';
import { availableBytes } from '../resources/fragment.mjs';
import { QUEUE_CONFIG } from './config.mjs';

const context = new AsyncLocalStorage();
const held = message => Object.assign(new Error(message), { code: 'EAGAIN', capacity: true });
const exists = async file =>
  fs.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
export async function settlementHold(homeDir = homedir()) {
  const { sqlite } = codexStatePaths(homeDir);
  if (await historyBusy(join(sqlite, '.maintenance'))) return 'Waiting for Codex data settlement. History maintenance is in progress.';
  const directory = sqlite + '-forks';
  if (!(await exists(directory))) return;
  if ((await fs.realpath(directory)) !== directory) throw held('Unsafe Codex settlement inventory.');
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      if (entry.isSymbolicLink()) throw held('Unsafe Codex fork.');
      continue;
    }
    const root = join(directory, entry.name);
    const status = await readSettlement(root);
    if ((status && status.status !== 'retained') || (await exists(join(root, '.finalizing'))) || (await exists(join(root, '.await-removal')))) return 'Waiting for Codex data settlement. Check hive-manager sqlite-reconcile --dry-run.';
  }
}

export async function dispatchHold({ homeDir = homedir(), interval = QUEUE_CONFIG.MIN_START_INTERVAL_MS, now = Date.now() } = {}) {
  const reason = await settlementHold(homeDir);
  if (reason) return reason;
  const last = await readState('dispatch');
  if (last?.pending) return 'Waiting for confirmed launch ownership. Check hive-manager tasks status.';
  if (last && (!Number.isSafeInteger(last.at) || now - last.at < interval)) return 'Waiting for the minimum interval after confirmed startup.';
}

export async function checkDispatch(homeDir = homedir(), beforeSpawn = false) {
  if (!context.getStore()) return;
  const reason = await settlementHold(homeDir);
  if (reason) throw held(reason);
  const path = join(homeDir, '.codex');
  const free = availableBytes(await (context.getStore().measure || fs.statfs)((await exists(path)) ? path : homeDir));
  const { policy } = await import('../../pressure/policy.mjs');
  const config = policy();
  if (free <= Math.max((config.resume * 2 ** 30) / 1e9, config.warn + config.startup)) throw held('Codex backing storage has ' + (free / 2 ** 30).toFixed(2) + ' GiB free. Waiting for checkout and merge headroom.');
  if (beforeSpawn) await saveState('dispatch', context.getStore().receipt);
}

export async function confirmDispatch() {
  const receipt = context.getStore()?.receipt;
  if (!receipt) return;
  receipt.at = Date.now();
  receipt.pending = false;
  await saveState('dispatch', receipt);
}
export async function withDispatch(options, run) {
  if (context.getStore()) return run();
  try {
    return await withStateLock(
      'dispatch',
      async () => {
        const reason = await dispatchHold(options);
        if (reason) throw held(reason);
        const receipt = { sessionId: options.sessionId, at: Date.now(), pending: true };
        return context.run({ receipt, measure: options.measure }, async () => {
          await checkDispatch(options.homeDir);
          const previous = await readState('dispatch');
          if (options.backend !== 'docker') await saveState('dispatch', receipt);
          const result = await run();
          if (receipt.pending) {
            if (result?.success === true) await confirmDispatch();
            else if (result?.success === false && !result.executionUuid && !result.uncertain) await saveState('dispatch', previous);
          }
          return result;
        });
      },
      { mode: 'pid', timeoutMs: 0, heartbeatMs: 5000 }
    );
  } catch (error) {
    if (error.cause?.code === 'EEXIST') throw held('Another launch is being confirmed.');
    throw error;
  }
}

// A launcher may die after Docker started and before writing its timestamp.
// Pace conservatively from the first verified observation after restart.
export async function reconcileDispatch(name, info, id) {
  if (!info.executionUuid || !id || id !== info.observedContainerId || !/^([a-f0-9]{64})$/.test(id)) return;
  const matches = last => last?.pending && (last.sessionId === name || last.sessionId === info.executionUuid);
  if (!matches(await readState('dispatch'))) return;
  await withStateLock(
    'dispatch',
    async () => {
      const last = await readState('dispatch');
      if (matches(last)) await saveState('dispatch', { ...last, pending: false, at: Date.now() });
    },
    { mode: 'pid', timeoutMs: 0 }
  );
}
