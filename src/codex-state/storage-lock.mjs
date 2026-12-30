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
export async function withCodexStorage(sqlite, operation, { waitMs = historyWaitMs, signal } = {}) {
  const directory = path.join(sqlite, '.maintenance');
  const start = performance.now();
  let queueMs;
  try {
    await prepareStorageDirectory(directory);
    return await withHistoryQueue(directory, { waitMs, signal }, lock => {
      queueMs = Math.round(performance.now() - start);
      if (process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1') console.warn('[codex-sqlite] history.lock waitMs=' + queueMs);
      return operation(lock);
    });
  } catch (cause) {
    const elapsedMs = Math.round(performance.now() - start);
    const waiting = queueMs === undefined;
    const code = signal?.aborted ? 'ECANCELED' : (sqliteCode(cause) ?? startupCode(cause.code ?? (waiting ? 'UNSAFE_STORAGE' : 'UNKNOWN')));
    const details = { lock: 'history.lock', queueMs: queueMs ?? elapsedMs, elapsedMs, code, category: category(code, waiting) };
    // Retain the original maintenance error for offline recovery. Never
    // describe a history wait as a credential exchange.
    const failure = waiting || signal?.aborted ? new Error('Codex SQLite history.lock ' + details.category + ' ' + code + ' after ' + elapsedMs + 'ms') : cause;
    throw Object.assign(failure, details, !waiting && !signal?.aborted && cause.code ? { code: cause.code } : {});
  }
}

export const ensureCodexHistory = (sqlite, { verbose = false, checkOnly = false, warn = console.warn, signal } = {}) => withCodexStorage(sqlite, ({ lockFd }) => runMaintenance({ operation: 'history', sqlite, verbose, checkOnly }, lockFd, warn, { signal }), { signal });

export const databaseName = /^[a-z][a-z0-9_]*_[0-9]+\.sqlite$/u;
