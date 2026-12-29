import { performance } from 'node:perf_hooks';
import { runMaintenance } from './maintenance/run.mjs';
/** Host-side maintenance for stock Codex. Never copy a live main file alone. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';
import { withSharedAuthRefreshLock } from '../lib/auth/shared-auth-refresh-lock.mjs';

export const databaseName = /^[a-z][a-z0-9_]*_[0-9]+\.sqlite$/u;
const historyName = /^thread_history_\d+\.sqlite$/u;
const suffixes = ['', '-wal', '-shm', '-journal'];

export async function inspectFile(file) {
  const stat = await fs.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Object.assign(new Error('Refusing an unsafe Codex SQLite file or sidecar.'), { code: 'UNSAFE_STORAGE' });
  return stat;
}

export async function inspectSet(file) {
  const entries = [];
  for (const suffix of suffixes) {
    const stat = await inspectFile(file + suffix);
    if (stat) entries.push({ suffix, size: stat.size });
  }
  return entries;
}

export function openDatabase(file, readOnly = true) {
  const db = new DatabaseSync(file, { readOnly, timeout: 5000 });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA temp_store = FILE');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function checkDatabase(db) {
  if (db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') throw Object.assign(new Error('database disk image is malformed'), { code: 'ERR_SQLITE_ERROR', errcode: 11 });
}

// Only for stopped task files and their private baseline. Any possible
// journaled change requires the normal SQLite online backup and validation.
export async function sameSnapshot(original, work) {
  const left = await inspectSet(original);
  const right = await inspectSet(work);
  if (!left[0]?.size || right[0]?.suffix !== '' || left[0].size !== right[0].size || [...left, ...right].some(entry => entry.suffix && entry.suffix !== '-shm' && entry.size)) return false;
  const baseline = await fs.open(original, constants.O_RDONLY | constants.O_NOFOLLOW);
  let task;
  try {
    task = await fs.open(work, constants.O_RDONLY | constants.O_NOFOLLOW);
    const a = Buffer.allocUnsafe(65536);
    const b = Buffer.allocUnsafe(a.length);
    for (let position = 0; position < left[0].size; position += a.length) {
      const size = Math.min(a.length, left[0].size - position);
      if ((await baseline.read(a, 0, size, position)).bytesRead !== size || (await task.read(b, 0, size, position)).bytesRead !== size || !a.subarray(0, size).equals(b.subarray(0, size))) return false;
    }
    return true;
  } finally {
    await Promise.all([baseline.close(), task?.close()]);
  }
}

export async function snapshot(file, destination) {
  const entries = await inspectSet(file);
  if (entries[0]?.suffix !== '') throw Object.assign(new Error('Missing Codex SQLite source.'), { code: 'ENOENT' });
  const db = openDatabase(file);
  try {
    await backup(db, destination);
    await fs.chmod(destination, 0o600);
  } finally {
    db.close();
  }
}

async function invalidHistory(file, entries) {
  if (entries[0].suffix !== '') return 'orphaned sidecars';
  if (!entries[0].size) return 'empty database';
  // Preserve even a corrupt WAL/SHM pair without asking SQLite to open it
  // when page one is already known to be invalid.
  if (entries[0].size) {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const header = Buffer.alloc(16);
      await handle.read(header);
      if (!header.equals(Buffer.from('SQLite format 3\0'))) return 'file is not a database (SQLite 26)';
    } finally {
      await handle.close();
    }
  }
  let db;
  try {
    db = openDatabase(file);
    checkDatabase(db);
    return null;
  } catch (error) {
    // Includes extended codes, but explicitly excludes BUSY, LOCKED, IOERR,
    // READONLY and CANTOPEN. None of those authorize moving user data.
    if ((error.errcode & 255) === 26) return 'file is not a database (SQLite 26)';
    if ((error.errcode & 255) === 11) return 'database disk image is malformed (SQLite 11)';
    throw error;
  } finally {
    db?.close();
  }
}

export async function quarantine(file, entries) {
  const directory = await fs.mkdtemp(path.join(path.dirname(file), '.quarantine-'));
  // Move the main file last. A failed sidecar rename must not enable an
  // empty replacement with a stale journal. Restore earlier moves on error.
  const moved = [];
  try {
    for (const { suffix } of entries.toReversed()) {
      const source = file + suffix;
      const target = path.join(directory, path.basename(source));
      await fs.rename(source, target);
      moved.push({ source, target });
    }
  } catch (error) {
    for (const { source, target } of moved.reverse()) await fs.rename(target, source);
    throw error;
  }
  return directory;
}

export async function withCodexStorage(sqlite, operation) {
  const directory = path.join(sqlite, '.maintenance');
  await prepareStorageDirectory(directory);
  const start = performance.now();
  try {
    return await withSharedAuthRefreshLock({ directory, lockName: 'history.lock', waitMs: 300000 }, lock => {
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

export async function repairHistory(sqlite, { warn = console.warn, verbose = false, checkOnly = false } = {}) {
  const names = new Set((await fs.readdir(sqlite)).map(name => name.replace(/-(?:wal|shm|journal)$/u, '')).filter(name => historyName.test(name)));
  const quarantines = [];
  for (const name of names) {
    const file = path.join(sqlite, name);
    const entries = await inspectSet(file);
    if (!entries.length) continue;
    const reason = await invalidHistory(file, entries);
    if (verbose) warn(`[codex-sqlite] ${name} ${JSON.stringify(entries)} ${reason || 'quick_check ok'}`);
    if (!reason) continue;
    if (checkOnly) throw new Error(`${name} failed validation (${reason}). Stop writers, back up and repair the history database.`);
    const directory = await quarantine(file, entries);
    warn(`Codex thread history ${name} is invalid (${reason}). Quarantined the database and sidecars in ${directory}. Codex will rebuild from available rollouts. History missing from rollouts may be lost.`);
    quarantines.push(directory);
  }
  return quarantines;
}

export const ensureCodexHistory = (sqlite, { verbose = false, checkOnly = false, warn = console.warn } = {}) => withCodexStorage(sqlite, ({ lockFd }) => runMaintenance({ operation: 'history', sqlite, verbose, checkOnly }, lockFd, warn));

// Offline operator action. Only a verified copy may displace the current
// store, which remains recoverable even when restoring an older backup.
export async function restoreHistory(sqlite, source, warn = console.warn) {
  const name = path.basename(source);
  const target = path.join(sqlite, name);
  if (!historyName.test(name) || !path.isAbsolute(source) || source === target || (await fs.realpath(source)) !== source) throw new Error('Specify an absolute path to a separate thread history backup.');
  return withCodexStorage(sqlite, async () => {
    const stage = await fs.mkdtemp(path.join(sqlite, '.restore-'));
    try {
      const file = path.join(stage, name);
      await snapshot(source, file);
      const db = openDatabase(file);
      try {
        if (db.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Invalid Codex thread history backup.');
        for (const table of ['thread_history_projection_state', 'thread_turns', 'thread_items']) db.prepare(`SELECT thread_id FROM ${table} LIMIT 0`).get();
      } finally {
        db.close();
      }
      const previous = await inspectSet(target);
      if (previous.length) {
        const directory = await quarantine(target, previous);
        warn(`Quarantined previous history in ${directory}. Restoring a backup may lose newer history missing from rollouts.`);
      }
      await fs.link(file, target);
      warn(`Restored verified Codex history backup ${name}.`);
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
  });
}
