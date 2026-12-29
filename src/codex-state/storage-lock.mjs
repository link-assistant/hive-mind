import { performance } from 'node:perf_hooks';
import { runMaintenance } from './maintenance/run.mjs';
import path from 'node:path';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';
import { withSharedAuthRefreshLock } from '../lib/auth/shared-auth-refresh-lock.mjs';
export async function withCodexStorage(sqlite, operation, { waitMs = 300000, signal } = {}) {
  const directory = path.join(sqlite, '.maintenance');
  await prepareStorageDirectory(directory);
  const start = performance.now();
  try {
    return await withSharedAuthRefreshLock({ directory, lockName: 'history.lock', waitMs, signal }, lock => {
      if (process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1') console.warn(`[codex-sqlite] history.lock waitMs=${Math.round(performance.now() - start)}`);
      return operation(lock);
    });
  } catch (error) {
    if (error.message.includes('shared authentication refresh lock')) {
      error.message = `Codex SQLite history.lock ${error.code || 'unsafe or unavailable'} after ${Math.round(performance.now() - start)}ms`;
    }
    throw error;
  }
}

export const ensureCodexHistory = (sqlite, { verbose = false, checkOnly = false, warn = console.warn } = {}) => withCodexStorage(sqlite, ({ lockFd }) => runMaintenance({ operation: 'history', sqlite, verbose, checkOnly }, lockFd, warn));

export const databaseName = /^[a-z][a-z0-9_]*_[0-9]+\.sqlite$/u;
