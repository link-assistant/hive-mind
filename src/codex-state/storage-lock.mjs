import { performance } from 'node:perf_hooks';
import { runMaintenance } from './maintenance/run.mjs';
import path from 'node:path';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';
import { historyWaitMs, withHistoryQueue } from './maintenance/queue.mjs';
import { sqliteCode } from '../lib/runtime/sqlite-code.mjs';
import { startupCode } from '../lib/cli/tasks/launch-failure.mjs';

function category(code, waiting) {
  if (code === 'ECANCELED') return 'cancelled';
  if (code === 'ENOTSUP') return 'unsupported';
  if (['SQLITE_NOTADB', 'SQLITE_CORRUPT', 'SQLITE_INVALID_INPUT', 'SQLITE_ORPHANED_SIDECAR'].includes(code)) return 'corrupt';
  if (['EBUSY', 'EAGAIN', 'SQLITE_BUSY', 'SQLITE_LOCKED'].includes(code) || (waiting && code === 'ETIMEDOUT')) return 'contention';
  if (['UNSAFE_STORAGE', 'ELOOP', 'ENOTDIR'].includes(code)) return 'unsafe';
  return waiting ? 'storage' : 'maintenance';
}
export function checkHistoryPlatform(platform = process.platform) {
  if (platform !== 'linux') throw Object.assign(new Error('Codex history requires Linux with flock in /usr/bin or /bin. Run the launcher inside Linux with canonical, non-symlink storage.'), { code: 'ENOTSUP' });
}
export async function withCodexStorage(sqlite, operation, { waitMs = historyWaitMs, signal, onTiming } = {}) {
  const directory = path.join(sqlite, '.maintenance');
  const start = performance.now();
  let queueMs, holdMs, ticketMs;
  let outcome = 'failed';
  try {
    checkHistoryPlatform();
    await prepareStorageDirectory(directory);
    const result = await withHistoryQueue(
      directory,
      {
        waitMs,
        signal,
        onLockWait: () => {
          ticketMs = Math.round(performance.now() - start);
        },
      },
      async lock => {
        const acquired = performance.now();
        queueMs = Math.round(acquired - start);
        if (process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1') console.warn('[codex-sqlite] history.lock waitMs=' + queueMs);
        try {
          return await operation(lock);
        } finally {
          holdMs = Math.round(performance.now() - acquired);
        }
      }
    );
    outcome = 'completed';
    return result;
  } catch (cause) {
    const elapsedMs = Math.round(performance.now() - start);
    const waiting = queueMs === undefined;
    const code = signal?.aborted ? 'ECANCELED' : (sqliteCode(cause) ?? startupCode(cause.code ?? (waiting ? 'UNSAFE_STORAGE' : 'UNKNOWN')));
    const details = { lock: 'history.lock', queueMs: queueMs ?? elapsedMs, elapsedMs, code, category: category(code, waiting) };
    // Retain the original maintenance error for offline recovery. Never
    // describe a history wait as a credential exchange.
    const failure = waiting || signal?.aborted ? new Error('Codex SQLite history.lock ' + details.category + ' ' + code + ' after ' + elapsedMs + 'ms' + (code === 'ENOTSUP' ? '. Use Linux with flock in /usr/bin or /bin.' : details.category === 'unsafe' ? '. Use a canonical, non-symlink storage path.' : '')) : cause;
    throw Object.assign(failure, details, !waiting && !signal?.aborted && cause.code ? { code: cause.code } : {});
  } finally {
    if (onTiming) {
      const elapsedMs = Math.round(performance.now() - start);
      try {
        await onTiming({ queueMs: queueMs ?? elapsedMs, ticketMs: ticketMs ?? elapsedMs, lockWaitMs: ticketMs == null ? null : (queueMs ?? elapsedMs) - ticketMs, holdMs: holdMs ?? null, elapsedMs, outcome });
      } catch {
        // A diagnostic sink cannot change the merge result or extend the lock.
      }
    }
  }
}

export const ensureCodexHistory = (sqlite, { verbose = false, checkOnly = false, warn = console.warn, signal } = {}) => withCodexStorage(sqlite, ({ lockFd }) => runMaintenance({ operation: 'history', sqlite, verbose, checkOnly }, lockFd, warn, { signal }), { signal });

export const databaseName = /^[a-z][a-z0-9_]*_[0-9]+\.sqlite$/u;
