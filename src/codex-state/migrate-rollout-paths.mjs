import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dockerCodexExecutionHome, prepareCodexRolloutAliases } from '../lib/agents/codex/task-scope.mjs';
import { inspectSet, openDatabase } from './sqlite.mjs';
import { withCodexStorage } from './storage-lock.mjs';
import { codexStatePaths } from './shared.mjs';

function validateIndex(db, name) {
  const table = db.prepare("SELECT type FROM pragma_table_list WHERE schema='main' AND name='threads'").get();
  const column = db.prepare("SELECT type, hidden FROM pragma_table_xinfo('threads') WHERE name='rollout_path'").get();
  if (table?.type !== 'table' || column?.hidden !== 0 || column?.type.toUpperCase() !== 'TEXT') {
    throw new Error('Incompatible ' + name + ' threads.rollout_path: expected a writable TEXT column, found ' + (column?.type || 'missing') + ' in ' + (table?.type || 'missing table'));
  }
  if (db.prepare("SELECT 1 FROM threads WHERE rollout_path IS NOT NULL AND typeof(rollout_path) <> 'text' LIMIT 1").get()) {
    throw new Error('Incompatible ' + name + ' threads.rollout_path: non-text values');
  }
}

/** Rebase stock Codex's thread indexes while all writers are stopped. */
export async function migrateLegacyCodexRolloutPaths(home = os.homedir()) {
  const { sqlite } = codexStatePaths(home);
  const info = await fs.lstat(sqlite).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return 0;
  if (!info.isDirectory() || (await fs.realpath(sqlite)) !== sqlite) throw new Error('Expected the Codex database inside the persisted .codex directory.');

  return withCodexStorage(sqlite, async ({ assertCurrent }) => {
    const files = await fs.readdir(sqlite);
    const names = [...new Set(files.map(name => name.replace(/-(?:wal|shm|journal)$/u, '')).filter(name => /^state(?:_[0-9]+)?\.sqlite$/u.test(name)))].sort();
    if (!names.length) return 0;
    // Validate all versions before modifying any. Keep only one database open
    // at a time. Each transaction is idempotent after a restart.
    const indexes = [];
    for (const name of names) {
      const file = path.join(sqlite, name);
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe Codex database entry: ' + name);
      await inspectSet(file);
      const db = openDatabase(file);
      try {
        validateIndex(db, name);
      } finally {
        db.close();
      }
      indexes.push({ name, file, stat });
    }
    await prepareCodexRolloutAliases(home, path.join(home, '.codex'));
    let updated = 0;
    for (const { name, file, stat } of indexes) {
      await assertCurrent();
      await inspectSet(file);
      const current = await fs.lstat(file);
      if (current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1) throw new Error('Codex database replaced during migration: ' + name);
      updated += migrateIndex(home, name, file);
    }
    return updated;
  });
}

function migrateIndex(home, name, file) {
  const legacyHome = path.join(home, '.hive-mind', 'codex-execution');
  const executionHome = dockerCodexExecutionHome(home);
  const db = openDatabase(file, false);
  try {
    db.exec('BEGIN IMMEDIATE');
    validateIndex(db, name);
    const update = db.prepare(`
      UPDATE threads
      SET rollout_path = :current || substr(rollout_path, length(:previous) + 1)
      WHERE substr(rollout_path, 1, length(:previous)) = :previous
    `);
    const remaining = db.prepare('SELECT 1 FROM threads WHERE substr(rollout_path, 1, length(:previous)) = :previous LIMIT 1');
    let updated = 0;
    for (const directory of ['sessions', 'archived_sessions']) {
      const previous = path.join(legacyHome, directory) + path.sep;
      updated += update.run({
        previous,
        current: path.join(executionHome, directory) + path.sep,
      }).changes;
      if (remaining.get({ previous })) throw new Error('Incomplete rollout path migration in ' + name);
    }
    // A new trigger or a cascading relationship must not silently change other records.
    if (db.prepare('SELECT total_changes() AS n').get().n !== updated) throw new Error('Unexpected additional writes in ' + name);
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Foreign key violation in ' + name);
    db.exec('COMMIT');
    return updated;
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const updated = await migrateLegacyCodexRolloutPaths();
  console.log(`Updated ${updated} legacy Codex rollout paths.`);
}
