import { availableBytes } from '../../lib/resources/fragment.mjs';
/** Off-path index maintenance. Only SQLite itself writes the live database. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { backup } from 'node:sqlite';
import { databaseName, inspectSet, openDatabase } from '../sqlite.mjs';
import { quote } from '../schema.mjs';

function problems(db) {
  const rows = db
    .prepare('PRAGMA main.integrity_check')
    .all()
    .map(row => row.integrity_check);
  return rows.length === 1 && rows[0] === 'ok' ? [] : rows;
}

function affected(db, errors) {
  const names = new Set();
  for (const message of errors) {
    const name = /^(?:row \d+ missing from index|wrong # of entries in index) ([a-z_][a-z_0-9]*)$/iu.exec(message)?.[1];
    if (!name || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=? AND sql IS NOT NULL").get(name)) throw new Error('Unresolved SQLite integrity failure. Retained the snapshot for offline inspection.');
    names.add(name);
  }
  return [...names];
}

// Compare the actual ordered keys, including duplicates and NULLs. For an
// expression or partial predicate we cannot safely evaluate, refuse repair.
function compare(db, name) {
  const { tbl_name: table, sql } = db.prepare("SELECT tbl_name,sql FROM sqlite_schema WHERE type='index' AND name=?").get(name);
  const cols = db.prepare('SELECT name FROM pragma_index_xinfo(?) WHERE key=1 ORDER BY seqno').all(name);
  const partial = db.prepare('SELECT partial FROM pragma_index_list(?) WHERE name=?').get(table, name).partial;
  const predicate = partial ? /\bWHERE\s+([\w\s"=<>!().+-]+)$/iu.exec(sql)?.[1] : '1';
  if (!predicate || cols.some(col => !col.name)) throw new Error('Unsupported index expression in ' + name);
  const fields = cols.map(col => quote(col.name)).join(',');
  const query = hint => {
    const statement = db.prepare('SELECT ' + fields + ' FROM ' + quote(table) + ' ' + hint + ' WHERE ' + predicate + ' ORDER BY ' + fields);
    statement.setReadBigInts(true);
    statement.setReturnArrays(true);
    return statement.iterate();
  };
  const indexed = query('INDEXED BY ' + quote(name));
  const scanned = query('NOT INDEXED');
  try {
    for (const row of scanned) {
      const other = indexed.next().value;
      if (!other || !row.every((value, i) => (value instanceof Uint8Array ? other[i] instanceof Uint8Array && Buffer.from(value).equals(other[i]) : value === other[i]))) return false;
    }
    return indexed.next().done;
  } finally {
    indexed.return?.();
    scanned.return?.();
  }
}

function rebuild(db, names) {
  for (const name of names) db.exec('REINDEX main.' + quote(name));
  if (problems(db).length || db.prepare('PRAGMA main.foreign_key_check').get() || names.some(name => !compare(db, name))) throw new Error('SQLite index validation failed after REINDEX');
}
export async function auditDatabase({ sqlite, directory, name, checkOnly }, warn) {
  if (!databaseName.test(name) || (await fs.realpath(directory)) !== directory) throw new Error('Unsafe SQLite audit path');
  const target = path.join(directory, name);
  const entries = await inspectSet(target);
  if (entries[0]?.suffix !== '') throw new Error('Incomplete SQLite database');
  const free = availableBytes(await fs.statfs(sqlite));
  if (free < entries.reduce((bytes, item) => bytes + item.size, 0) * 4 + 16 * 1024 * 1024) throw Object.assign(new Error('Insufficient space for reversible SQLite validation'), { code: 'ENOSPC' });
  const evidence = await fs.mkdtemp(path.join(sqlite, '.index-audit-'));
  let retain = false;
  const file = path.join(evidence, name);
  const info = await fs.lstat(target);
  const db = openDatabase(target, checkOnly);
  try {
    const version = () => db.prepare('PRAGMA data_version').get().data_version;
    const start = version();
    await backup(db, file);
    await fs.chmod(file, 0o600);
    const snapshot = openDatabase(file);
    let names;
    try {
      const errors = problems(snapshot);
      if (!errors.length && !snapshot.prepare('PRAGMA foreign_key_check').get()) return { repaired: [] };
      retain = true;
      names = affected(snapshot, errors);
      if (!names.length) throw new Error('Foreign key violation in ' + name);
      for (const index of names) warn('[codex-sqlite] ' + name + ' integrity failure ' + index + ' index/table agreement=' + compare(snapshot, index));
      if (checkOnly) throw new Error('Invalid SQLite indexes: ' + names.join(', '));
    } finally {
      snapshot.close();
    }
    const stage = path.join(evidence, 'stage');
    await fs.copyFile(file, stage);
    const candidate = openDatabase(stage, false);
    try {
      rebuild(candidate, names);
    } finally {
      candidate.close();
    }
    await fs.unlink(stage);
    // A newer commit invalidates the evidence. Never rename an old backup
    // over a live file, even if a writer opens it during the audit.
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = await fs.lstat(target);
      if (version() !== start || current.ino !== info.ino || current.dev !== info.dev) throw new Error('SQLite changed during validation. Retry on a fresh snapshot.');
      rebuild(db, names);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    warn('[codex-sqlite] ' + name + ' rebuilt and verified ' + names.join(', ') + ' backup=' + path.basename(evidence));
    return { repaired: names, evidence: path.basename(evidence) };
  } finally {
    db.close();
    if (!retain) await fs.rm(evidence, { recursive: true, force: true });
  }
}
