import { writerGeneration } from './writer.mjs';
import { confirmedRemoval, clearRemoval } from './receipt.mjs';
import { privateAttempt, preparePrivate, preservePrivate } from './private.mjs';
import { writeEvidence } from '../recovery/evidence-file.mjs';
import { databaseCapacity, allocate } from './capacity.mjs';
import { historyDiagnosis, startupCode } from '../lib/cli/tasks/launch-failure.mjs';
import { generation, mergeGeneration } from './maintenance/generation.mjs';
import { settle } from './settlement.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { runMaintenance } from './maintenance/run.mjs';
import { codexStatePaths } from './shared.mjs';
import { databaseName, ensureCodexHistory, withCodexStorage } from './storage-lock.mjs';

export function forkPaths(sqlite, sessionId) {
  if (!sessionId || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(sessionId)) throw Object.assign(new Error('Invalid Codex SQLite session ID.'), { code: 'EINVAL' });
  const root = path.join(sqlite + '-forks', sessionId);
  return { root, baseline: path.join(root, 'base'), work: path.join(root, 'work') };
}

export function taskDatabaseDirectory(sqlite, sessionId, env) {
  const mode = env.HIVE_MIND_CODEX_SQLITE_MODE || 'fork';
  if (mode === 'changes') return forkPaths(sqlite, sessionId).work;
  if (!['fork', 'shared'].includes(mode)) throw Object.assign(new Error('Choose fork, changes or shared for Codex SQLite storage.'), { code: 'EINVAL' });
  return mode === 'shared' || !sessionId ? sqlite : forkPaths(sqlite, sessionId).work;
}

export async function prepareTaskDatabases({ sqlite, sessionId, env = process.env, owner, warn = console.warn, worker, signal }) {
  const options = { warn, signal, verbose: env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' };
  const directory = taskDatabaseDirectory(sqlite, sessionId, env);
  if (directory === sqlite) {
    await ensureCodexHistory(sqlite, options);
    return sqlite;
  }
  const { root, baseline, work } = forkPaths(sqlite, sessionId);
  await allocate(() =>
    withCodexStorage(
      sqlite,
      async ({ lockFd }) => {
        if (env.HIVE_MIND_CODEX_SQLITE_MODE === 'changes') {
          await databaseCapacity(sqlite, undefined, true);
          await preparePrivate(sqlite, sessionId, owner);
          return;
        }
        // Prior private attempt IDs cannot be recycled as legacy forks.
        await fs.lstat(path.join(sqlite + '-archive', sessionId)).then(
          () => {
            throw new Error('Private Codex attempt already exists.');
          },
          error => {
            if (error.code !== 'ENOENT') throw error;
          }
        );
        await databaseCapacity(sqlite);
        await clearRemoval(sqlite, sessionId);
        await runMaintenance({ operation: 'prepare', sqlite, root, baseline, work, sessionId, verbose: options.verbose }, lockFd, warn, { worker, signal });
      },
      { signal }
    )
  );
  return work;
}

export async function mergeTaskDatabases({ sqlite, sessionId, owner, retain = false, deferCleanup, verifyWriter, signal, onTiming, warn = console.warn, verbose = process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' }) {
  const { root, baseline, work } = forkPaths(sqlite, sessionId);
  const exists = () =>
    fs.lstat(root).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  const original = await exists();
  if (!original) return false;
  const writer = await writerGeneration(root);
  let outcome = 'absent';
  let databases;
  let removalMs;
  let allocated = false;
  return allocate(
    () =>
      withCodexStorage(
        sqlite,
        async ({ lockFd, assertCurrent }) => {
          const fork = await exists();
          if (!fork) return confirmedRemoval(sqlite, sessionId, { dev: original.dev, ino: original.ino, writer }, owner);
          if (writer !== (await writerGeneration(root)) || fork.ino !== original.ino || fork.dev !== original.dev) throw new Error('Codex fork replaced during admission');
          for (const directory of [baseline, work]) {
            if ((await fs.realpath(directory)) !== directory || !(await fs.lstat(directory)).isDirectory()) throw new Error('Unsafe Codex SQLite fork.');
          }
          // A poll may have waited for a different maintenance operation. Recheck
          // ownership under the lock before opening either database for a merge.
          if (verifyWriter && !(await verifyWriter(fork))) throw new Error('Codex fork ownership changed while waiting for the history lock.');
          const attempt = await privateAttempt(sqlite, sessionId, owner);
          const store = attempt?.store ?? sqlite;

          if (attempt) {
            for (const entry of await fs.readdir(work, { withFileTypes: true })) {
              if (!entry.isFile() || !databaseName.test(entry.name.replace(/-(?:wal|journal|shm)$/u, ''))) throw new Error('Unknown private database file. Retaining the fork for inspection.');
            }
          }
          outcome = 'unchanged';
          const merged = await mergeGeneration({ root, baseline, work, sqlite: store, writer }, async () => {
            await databaseCapacity(store, work);
            allocated = true;
            outcome = 'merged';
            databases = await runMaintenance({ operation: 'merge', sqlite: store, root, baseline, work, sessionId, verbose }, lockFd, warn, { signal });
          });
          await assertCurrent();
          if ((await fs.readdir(work)).some(name => name.startsWith('.quarantine-'))) {
            outcome = 'quarantined';
            warn(`Retaining ${root} for recovery of quarantined history.`);
          } else {
            const verifyAudit = attempt && (await preservePrivate(attempt, writer));
            if (retain) return true;
            const remove = () => fs.rm(root, { recursive: true, force: true });
            if (deferCleanup) {
              deferCleanup(() =>
                mergeTaskDatabases({
                  sqlite,
                  sessionId,
                  owner,
                  warn,
                  onTiming,
                  verbose,
                  verifyWriter: async current => writer === (await writerGeneration(root)) && current.ino === fork.ino && current.dev === fork.dev && (!verifyWriter || (await verifyWriter(current))),
                })
              );
            } else {
              if (verifyWriter && !(await verifyWriter(fork))) throw new Error('Codex writer ownership changed before final cleanup.');
              const current = await exists();
              if (current?.dev !== fork.dev || current.ino !== fork.ino) throw new Error('Codex fork replaced before final cleanup.');
              await assertCurrent();
              if (!merged || (verifyAudit && !(await verifyAudit())) || (await generation(work)) !== merged) throw new Error('Codex work changed before final cleanup. Retaining the fork.');
              if (attempt && (await privateAttempt(sqlite, sessionId, owner))?.identity.account !== attempt.identity.account) throw new Error('Private Codex owner changed before final cleanup.');
              await writeEvidence(path.join(sqlite, '.maintenance', 'settled'), sessionId + '.json', { sessionId, outcome, writer, account: attempt?.identity.account, dev: fork.dev, ino: fork.ino, verifiedAt: Date.now() });
              const started = Date.now();
              await remove();
              removalMs = Date.now() - started;
            }
          }
          return true;
        },
        { signal, onTiming: timing => onTiming?.({ ...timing, sessionId, ...(removalMs !== undefined && { removalMs }), ...(databases && { databases }), outcome: timing.outcome === 'completed' ? outcome : timing.outcome }) }
      ),
    () => allocated
  );
}

export async function finishCodexTask({ verifyWriter, sessionId, owner, homeDir = os.homedir(), retain, deferCleanup, verbose, onTiming }) {
  const { sqlite } = codexStatePaths(homeDir);
  try {
    // Snapshot resumes retain the original bind mount.
    let original = sessionId;
    for (;;) {
      const { root } = forkPaths(sqlite, original);
      const exists = await fs.lstat(root).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (exists && (await settle(root, sessionId, 'docker', () => mergeTaskDatabases({ sqlite, sessionId: original, owner, verifyWriter, retain, deferCleanup, verbose, onTiming })))) return true;
      if (!/-resume-\d+$/u.test(original)) return false;
      original = original.replace(/-resume-\d+$/u, '');
    }
  } catch (error) {
    console.error(`Codex SQLite merge failed for ${sessionId}. The fork was retained. Stop writers and retry the merge. ${historyDiagnosis(error)} ${startupCode(error.code)} ${error.message}`);
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, sessionId] = process.argv.slice(2);
  const { sqlite } = codexStatePaths(os.homedir());
  if (action === 'merge' && sessionId) {
    // The low-level command is also used for detached offline snapshots.
    // A controller-owned fork needs the manager's Docker and writer probes.
    const { root } = forkPaths(sqlite, sessionId);
    const { readState } = await import('../pressure/state.mjs');
    const verifyWriter = async () => {
      const files = await fs.readdir(root);
      if (sessionId.startsWith('local-') || (await readState('managed')) || ['.private.json', '.writer-generation.json', '.settlement.json', '.await-removal', '.finalizing'].some(file => files.includes(file))) throw new Error('Managed Codex fork. Check hive-manager sqlite-reconcile --dry-run ' + sessionId);
      return true;
    };
    if (!(await mergeTaskDatabases({ sqlite, sessionId, verbose: true, verifyWriter })) && !(await confirmedRemoval(sqlite, sessionId))) throw new Error('No matching Codex SQLite fork.');
  } else if (['check', 'repair'].includes(action)) {
    await ensureCodexHistory(sqlite, { checkOnly: action === 'check', verbose: true });
    const { auditStores } = await import('./maintenance/schedule.mjs');
    const results = await auditStores({ sqlite, checkOnly: action === 'check' });
    if (results.some(entry => entry.error)) throw new Error('Unresolved Codex SQLite validation failures. See the affected copies above.');
  } else if (action === 'restore' && sessionId) {
    await runMaintenance({ operation: 'restore', sqlite, source: sessionId }, 'ignore', console.warn);
  } else throw new Error('Usage: forks.mjs check | repair | restore /path/thread_history_N.sqlite | merge SESSION_ID');
}
