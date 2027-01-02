import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { lockDescriptor, withSharedAuthRefreshLock } from '../../lib/auth/shared-auth-refresh-lock.mjs';

export const historyWaitMs = 1_800_000;
const ticket = /^ticket-([0-9]{16})-[a-f0-9-]{36}$/u;
const unsafe = () => Object.assign(new Error('Unsafe history queue entry'), { code: 'UNSAFE_STORAGE' });

// flock guarantees exclusion, but a new arrival can barge ahead of a
// sleeping waiter. Serialize only ticket assignment. Each waiter sleeps in
// the kernel on its immediate predecessor, never on a PID or wall clock.
// history.lock remains the authority, including for older binaries and
// maintenance workers that outlive the parent holding a queue ticket.
export async function withHistoryQueue(directory, { waitMs, signal, onLockWait }, operation) {
  if (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > historyWaitMs) throw new RangeError('Invalid history wait');
  const end = performance.now() + waitMs;
  const remaining = () => {
    signal?.throwIfAborted();
    const ms = Math.ceil(end - performance.now());
    if (ms < 1) throw Object.assign(new Error('History queue deadline'), { code: 'ETIMEDOUT' });
    return ms;
  };
  let file, handle, prior;
  try {
    await withSharedAuthRefreshLock({ directory, lockName: 'admission.lock', waitMs: Math.min(300000, remaining()), signal }, async ({ assertCurrent }) => {
      prior = (await fs.readdir(directory)).filter(name => ticket.test(name)).sort();
      const next = prior.length ? Number(ticket.exec(prior.at(-1))[1]) + 1 : 1;
      if (!Number.isSafeInteger(next)) throw unsafe();
      file = path.join(directory, 'ticket-' + String(next).padStart(16, '0') + '-' + randomUUID());
      await assertCurrent();
      handle = await fs.open(file, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_RDWR, 0o600);
      await lockDescriptor(handle, remaining(), signal);
    });
    // Cancellation or crash of the immediate predecessor need not mean
    // earlier workers finished. Recheck all older tickets, newest first.
    for (const name of prior.reverse()) {
      const target = path.join(directory, name);
      const older = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!older) continue;
      try {
        const info = await older.stat();
        if (!info.isFile() || info.nlink > 1 || info.uid !== process.getuid() || info.mode & 0o077) throw unsafe();
        await lockDescriptor(older, remaining(), signal);
        // Normal exit unlinks while locked. Only a crashed owner leaves
        // its private, never reused ticket behind.
        await fs.rm(target, { force: true });
      } finally {
        await older.close();
      }
    }
    onLockWait?.();
    return await withSharedAuthRefreshLock({ directory, lockName: 'history.lock', waitMs: remaining(), signal }, operation);
  } finally {
    if (handle) {
      try {
        await fs.rm(file, { force: true });
      } finally {
        await handle.close();
      }
    }
  }
}

// A live ticket covers a waiter between assignment and history.lock. An
// abandoned ticket must not freeze intake. Probes never create or unlink files.
export async function historyBusy(directory) {
  const names = await fs.readdir(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!names) return false;
  if ((await fs.realpath(directory)) !== directory) throw unsafe();
  for (const name of ['admission.lock', ...names.filter(item => ticket.test(item)), 'history.lock']) {
    const file = path.join(directory, name);
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!handle) continue;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink > 1 || stat.mode & 0o077) throw unsafe();
      if (!(await lockDescriptor(handle, 2000, undefined, true))) return true;
    } finally {
      await handle.close();
    }
  }
  return false;
}
