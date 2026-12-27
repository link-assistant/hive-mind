import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';
import { codexStatePaths } from './shared.mjs';
import { databaseName, ensureCodexHistory, repairHistory, restoreHistory, snapshot, withCodexStorage } from './sqlite.mjs';
import { mergeDatabase } from './merge.mjs';

export function forkPaths(sqlite, sessionId) {
  if (!sessionId || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(sessionId)) throw Object.assign(new Error('Invalid Codex SQLite session ID.'), { code: 'EINVAL' });
  const root = path.join(sqlite + '-forks', sessionId);
  return { root, baseline: path.join(root, 'base'), work: path.join(root, 'work') };
}

export function taskDatabaseDirectory(sqlite, sessionId, env) {
  const mode = env.HIVE_MIND_CODEX_SQLITE_MODE || 'fork';
  if (!['fork', 'shared'].includes(mode)) throw Object.assign(new Error('Choose fork or shared for Codex SQLite storage.'), { code: 'EINVAL' });
  return mode === 'shared' || !sessionId ? sqlite : forkPaths(sqlite, sessionId).work;
}

async function databases(directory) {
  const files = new Set(await fs.readdir(directory));
  for (const file of files) {
    const name = file.replace(/-(?:wal|shm|journal)$/u, '');
    if (name !== file && databaseName.test(name) && !files.has(name)) throw Object.assign(new Error('Orphaned Codex SQLite sidecar for ' + name), { code: 'SQLITE_ORPHANED_SIDECAR' });
  }
  return [...files].filter(name => databaseName.test(name)).sort();
}

export async function prepareTaskDatabases({ sqlite, sessionId, env = process.env, warn = console.warn }) {
  const options = { warn, verbose: env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' };
  const directory = taskDatabaseDirectory(sqlite, sessionId, env);
  if (directory === sqlite) {
    await ensureCodexHistory(sqlite, options);
    return sqlite;
  }
  const { root, baseline, work } = forkPaths(sqlite, sessionId);
  await withCodexStorage(sqlite, async () => {
    await repairHistory(sqlite, options);
    await prepareStorageDirectory(path.dirname(root));
    // Never let two launches reuse the same writable directory.
    await fs.mkdir(root, { mode: 0o700 });
    try {
      await fs.mkdir(work, { mode: 0o700 });
      await fs.mkdir(baseline, { mode: 0o700 });
      for (const name of await databases(sqlite)) {
        const original = path.join(baseline, name);
        await snapshot(path.join(sqlite, name), original);
        await fs.copyFile(original, path.join(work, name), constants.COPYFILE_FICLONE);
        if (options.verbose) warn(`[codex-sqlite] ${sessionId} snapshot ${name} ${(await fs.stat(original)).size} bytes`);
      }
    } catch (error) {
      try {
        await fs.rm(root, { recursive: true, force: true });
      } catch {
        if (error instanceof Error) error.cleanupFailed = true;
      }
      throw error;
    }
  });
  return work;
}

export async function mergeTaskDatabases({ sqlite, sessionId, retain = false, deferCleanup, warn = console.warn, verbose = process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' }) {
  const { root, baseline, work } = forkPaths(sqlite, sessionId);
  const exists = () =>
    fs.lstat(root).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  if (!(await exists())) return false;
  return withCodexStorage(sqlite, async () => {
    const fork = await exists();
    if (!fork) return false;
    for (const directory of [baseline, work]) {
      if ((await fs.realpath(directory)) !== directory || !(await fs.lstat(directory)).isDirectory()) throw new Error('Unsafe Codex SQLite fork.');
    }
    await repairHistory(sqlite, { warn, verbose });
    // Never infer deletions from a missing or damaged file. Retain the fork
    // for recovery instead of replacing good data or losing the evidence.
    await repairHistory(work, { warn, verbose, checkOnly: true });
    const names = await databases(work);
    if ((await databases(baseline)).some(name => !names.includes(name))) throw new Error('Missing Codex SQLite work database. Restore it before merging.');
    const staging = await fs.mkdtemp(path.join(root, 'merge-'));
    try {
      for (const name of names) {
        const changed = await mergeDatabase({ name, sqlite, work, baseline, staging });
        if (verbose) warn(`[codex-sqlite] ${sessionId} ${changed ? 'merged' : 'unchanged'} ${name}`);
      }
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
    if ((await fs.readdir(work)).some(name => name.startsWith('.quarantine-'))) warn(`Retaining ${root} for recovery of quarantined history.`);
    else if (!retain) {
      const remove = () => fs.rm(root, { recursive: true, force: true });
      if (deferCleanup) {
        deferCleanup(() =>
          withCodexStorage(sqlite, async () => {
            const current = await exists();
            if (current?.ino === fork.ino && current.dev === fork.dev) await remove();
          })
        );
      } else await remove();
    }
    return true;
  });
}

export async function finishCodexTask({ sessionId, homeDir = os.homedir(), retain, deferCleanup, verbose }) {
  const { sqlite } = codexStatePaths(homeDir);
  try {
    // Snapshot resumes retain the original bind mount.
    let original = sessionId;
    for (;;) {
      if (await mergeTaskDatabases({ sqlite, sessionId: original, retain, deferCleanup, verbose })) return true;
      if (!/-resume-\d+$/u.test(original)) return false;
      original = original.replace(/-resume-\d+$/u, '');
    }
  } catch (error) {
    console.error(`Codex SQLite merge failed for ${sessionId}. The fork was retained. Stop writers and retry the merge. ${error.message}`);
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, sessionId] = process.argv.slice(2);
  const { sqlite } = codexStatePaths(os.homedir());
  if (action === 'merge' && sessionId) {
    if (!(await mergeTaskDatabases({ sqlite, sessionId, verbose: true }))) throw new Error('No matching Codex SQLite fork.');
  } else if (['check', 'repair'].includes(action)) {
    await ensureCodexHistory(sqlite, { checkOnly: action === 'check', verbose: true });
  } else if (action === 'restore' && sessionId) {
    await restoreHistory(sqlite, sessionId);
  } else throw new Error('Usage: forks.mjs check | repair | restore /path/thread_history_N.sqlite | merge SESSION_ID');
}
