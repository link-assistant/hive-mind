/**
 * Cross-process exclusive locks over the durable bot state directory.
 *
 * Issue #2146 introduced two background maintainers — the Formal AI sidecar
 * lifecycle and the agentic-CLI refresh — that must never interleave with the
 * work they maintain. Both need the same primitive, so it lives here once.
 *
 * `mkdir` is the lock: it is atomic on every filesystem the bot runs on, unlike
 * "check then create" with a regular file. A lock older than `staleMs` is
 * broken so a killed process cannot deadlock the bot forever. Breaking it is
 * itself serialised (issue #3278): two waiters that both saw the old lock as
 * stale used to remove it one after the other, the second removing the fresh
 * lock the first had just taken, and both ran the critical section.
 *
 * Issue #4143 attaches the owner to the lock: `<lock>/owner.json` records the
 * PID, hostname and PID namespace of the holder. A lock whose holder died on
 * this host and namespace is released at once instead of after `staleMs`.
 * `HIVE_MIND_STATE_LOCK_MODE` (or the `mode` option) selects the strategy:
 * `pid` (default: owner liveness, or age when the owner cannot be probed), `age` (age only) or `none` (no
 * lock, for single-process setups and filesystems without atomic mkdir).
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2146
 * @see https://github.com/link-assistant/hive-mind/issues/4143
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveBotStateDir } from './session-store.lib.mjs';

export const DEFAULT_STATE_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_STATE_LOCK_STALE_MS = 15 * 60 * 1000;
export const DEFAULT_STATE_LOCK_POLL_MS = 250;

export const STATE_LOCK_MODES = Object.freeze(['pid', 'age', 'none']);
const OWNER_FILE = 'owner.json';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Lock strategy from the option or `HIVE_MIND_STATE_LOCK_MODE`. */
export const resolveStateLockMode = (mode, env = process.env) => {
  const value = String(mode || env.HIVE_MIND_STATE_LOCK_MODE || 'pid')
    .trim()
    .toLowerCase();
  if (!STATE_LOCK_MODES.includes(value)) throw new Error(`Unknown state lock mode "${value}"; use ${STATE_LOCK_MODES.join(', ')}`);
  return value;
};

const readPidNamespace = () => {
  try {
    return fs.readlinkSync('/proc/self/ns/pid'); // hive-sync-ok: one-time read of a procfs link
  } catch {
    return null;
  }
};
let pidNamespace;

/** Identity written into a lock: same host and PID namespace means the PID can be probed. */
export const currentLockOwner = (now = () => Date.now()) => {
  pidNamespace ??= readPidNamespace() ?? '';
  return { pid: process.pid, hostname: os.hostname(), pidNamespace, acquiredAt: new Date(now()).toISOString() };
};

/** `kill(pid, 0)`: EPERM means the PID exists under another user. */
export const processIsAlive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

const localOwnerPid = (owner, self) => {
  const pid = Number(owner?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (owner.hostname !== self.hostname || (owner.pidNamespace ?? '') !== (self.pidNamespace ?? '')) return null;
  return pid;
};

/** Whether the recorded owner is provably dead (same host and namespace, no such PID). */
export const isLockOwnerDead = (owner, { self = currentLockOwner(), isAlive = processIsAlive } = {}) => {
  const pid = localOwnerPid(owner, self);
  return pid !== null && pid !== self.pid && !isAlive(pid);
};

const readLockOwner = async (fsp, lockPath) => {
  try {
    return JSON.parse(await fsp.readFile(path.join(lockPath, OWNER_FILE), 'utf8'));
  } catch {
    return null;
  }
};

/** Absolute path of the lock directory backing `name`. */
export const resolveStateLockPath = (name, env = process.env) => path.join(resolveBotStateDir(env), `${name}.lock`);

const lockAge = async (fsp, target, now) => {
  try {
    return now() - (await fsp.stat(target)).mtimeMs;
  } catch {
    return null;
  }
};

/**
 * Remove a stale lock while holding `<lock>.break`, re-checking its age under
 * that guard, so a lock taken after the first check is never removed. Returns
 * whether the caller should retry at once (the lock is gone or was broken).
 */
const breakStaleLock = async ({ fsp, lockPath, staleMs, now, staleReason }) => {
  const guard = `${lockPath}.break`;
  try {
    await fsp.mkdir(guard);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    // A breaker that died inside this short section must not block forever.
    if ((await lockAge(fsp, guard, now)) > staleMs) await fsp.rm(guard, { recursive: true, force: true });
    return false;
  }
  try {
    const age = await lockAge(fsp, lockPath, now);
    if (age === null) return true;
    if (!(await staleReason(age))) return false;
    await fsp.rm(lockPath, { recursive: true, force: true });
    return true;
  } finally {
    await fsp.rm(guard, { recursive: true, force: true }).catch(() => {});
  }
};

/**
 * Run `fn` while holding the named state lock.
 *
 * @param {string} name - Lock name, e.g. `formal-ai-sidecar`.
 * @param {() => Promise<any>} fn - Critical section.
 * @param {{lockPath?: string}} [options] - `lockPath` puts the lock next to state kept elsewhere.
 * @returns {Promise<any>} Whatever `fn` resolves to.
 */
export const withStateLock = async (name, fn, { env = process.env, fsImpl = fs, now = () => Date.now(), timeoutMs = DEFAULT_STATE_LOCK_TIMEOUT_MS, staleMs = DEFAULT_STATE_LOCK_STALE_MS, pollMs = DEFAULT_STATE_LOCK_POLL_MS, sleepImpl = sleep, log = null, trace = null, lockPath = resolveStateLockPath(name, env), mode, heartbeatMs = 0, isAlive = processIsAlive } = {}) => {
  const lockMode = resolveStateLockMode(mode, env);
  if (lockMode === 'none') return fn();
  const fsp = fsImpl.promises;
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  const self = currentLockOwner(now);
  const staleReason = async age => {
    if (lockMode === 'pid') {
      const pid = localOwnerPid(await readLockOwner(fsp, lockPath), self);
      if (pid !== null) return pid === self.pid || isAlive(pid) ? null : 'dead';
    }
    return age > staleMs && (lockMode === 'age' || (await lockAge(fsp, lockPath, now)) > staleMs) ? 'age' : null;
  };

  const deadline = now() + timeoutMs;
  let waited = false;
  for (;;) {
    try {
      await fsp.mkdir(lockPath);
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;

      const age = await lockAge(fsp, lockPath, now);
      // The holder released it between mkdir and stat; retry immediately.
      if (age === null) continue;

      const stale = await staleReason(age);
      if (stale) {
        if (log) await log(stale === 'dead' ? `⚠️ ${name} lock holder exited without releasing it; breaking it` : `⚠️ ${name} lock held for ${Math.round(age / 1000)}s; breaking it`);
        if (await breakStaleLock({ fsp, lockPath, staleMs, now, staleReason })) continue;
      }

      // Issue #4143: with --verbose, name the holder once so a stuck lock can be diagnosed.
      if (trace && !waited) {
        waited = true;
        const owner = await readLockOwner(fsp, lockPath);
        await trace(`Waiting for the ${name} lock at ${lockPath}${owner ? ` held by pid ${owner.pid} on ${owner.hostname}` : ''}`);
      }
      if (now() >= deadline) throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the ${name} lock at ${lockPath}`, { cause: error });
      await sleepImpl(pollMs);
    }
  }

  const ownerPath = path.join(lockPath, OWNER_FILE);
  let timer;
  let updating;
  const ownsLock = async () => (await readLockOwner(fsp, lockPath))?.heartbeatFile === self.heartbeatFile;
  try {
    if (heartbeatMs > 0) {
      // An in-flight refresh must never overwrite a replacement owner's
      // identity. Rename a per-acquisition heartbeat to renew directory mtime.
      self.heartbeatFile = `heartbeat-${randomUUID()}.json`;
      self.acquiredAt = new Date(now()).toISOString();
      await fsp.writeFile(ownerPath, JSON.stringify(self), { mode: 0o600, flag: 'wx' });
      const heartbeat = path.join(lockPath, self.heartbeatFile);
      const refresh = async () => {
        if (!(await ownsLock())) return;
        const heartbeatAt = new Date(now()).toISOString();
        await fsp.writeFile(`${heartbeat}.tmp`, JSON.stringify({ heartbeatAt }), { mode: 0o600 });
        await fsp.rename(`${heartbeat}.tmp`, heartbeat);
      };
      await refresh();
      timer = setInterval(() => {
        if (!updating)
          updating = refresh()
            .catch(() => trace?.(`Could not refresh ${name} heartbeat`))
            .finally(() => {
              updating = null;
            });
      }, heartbeatMs);
      timer.unref();
    } else if (lockMode === 'pid') {
      await fsp.writeFile(ownerPath, JSON.stringify(self)).catch(() => {});
    }
    return await fn();
  } finally {
    clearInterval(timer);
    await updating;
    try {
      if (!timer || (await ownsLock())) await fsp.rm(lockPath, { recursive: true, force: true });
    } catch {
      // Losing the release is recoverable through the stale-lock path above.
    }
  }
};

export default { DEFAULT_STATE_LOCK_POLL_MS, DEFAULT_STATE_LOCK_STALE_MS, DEFAULT_STATE_LOCK_TIMEOUT_MS, STATE_LOCK_MODES, currentLockOwner, isLockOwnerDead, processIsAlive, resolveStateLockMode, resolveStateLockPath, withStateLock };
