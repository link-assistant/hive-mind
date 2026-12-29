import { settle } from './settlement.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { codexStatePaths } from './shared.mjs';
import { prepareTaskDatabases, mergeTaskDatabases, forkPaths } from './forks.mjs';

// Docker tasks already see only their private work directory. Local/screen
// invocations have no container monitor, so own the fork for the scope lifetime.
export function createCodexStorageScope(allocator, env) {
  let pending;
  return {
    async createScope(options) {
      const codexHome = await allocator.createScope(options);
      const { sqlite } = codexStatePaths(env.HOME || path.dirname(options.baseCodexHome));
      const sessionId = env.HIVE_MIND_PARENT_SESSION_ID ? undefined : 'local-' + randomUUID();
      const sqliteHome = await prepareTaskDatabases({ sqlite, sessionId, env });
      if (sqliteHome !== sqlite) pending = { sqlite, sessionId };
      return { codexHome, sqliteHome };
    },
    async dispose(options) {
      try {
        if (pending) {
          const fork = pending;
          pending = null;
          await settle(forkPaths(fork.sqlite, fork.sessionId).root, fork.sessionId, 'local', () => mergeTaskDatabases(fork));
        }
      } finally {
        await allocator.dispose(options);
      }
    },
  };
}
