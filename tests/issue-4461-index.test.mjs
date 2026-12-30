/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { runMaintenance } from '../src/codex-state/maintenance/run.mjs';
import { withCodexStorage } from '../src/codex-state/sqlite.mjs';

test('index-only damage survives quick_check but is repaired under WAL without replacing the database', { timeout: 20000 }, async t => {
  const sqlite = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-index-'));
  t.after(() => fs.rm(sqlite, { recursive: true, force: true }));
  const name = 'state_5.sqlite';
  const file = path.join(sqlite, name);
  const db = new DatabaseSync(file);
  db.enableDefensive?.(false);
  t.after(() => db.close());
  db.exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE threads(id INTEGER PRIMARY KEY, stamp INTEGER, old INTEGER, hidden INTEGER);
 INSERT INTO threads VALUES(5456,21,10,0),(5460,42,20,0);
 CREATE INDEX visible ON threads(old) WHERE hidden=0;
 PRAGMA writable_schema=ON;
 UPDATE sqlite_schema SET sql='CREATE INDEX visible ON threads(stamp) WHERE hidden=0' WHERE name='visible';
 PRAGMA writable_schema=OFF;
 PRAGMA schema_version=123;
 INSERT INTO threads VALUES(5461,55,55,0);`);
  const read = (connection, index) =>
    connection
      .prepare('SELECT stamp FROM threads ' + index + ' WHERE hidden=0 ORDER BY stamp')
      .all()
      .map(r => r.stamp);
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  assert.equal(db.prepare('PRAGMA integrity_check').all().length, 2);
  assert.deepEqual(read(db, 'INDEXED BY visible'), [10, 20, 55]);
  const messages = [];
  const audit = checkOnly => withCodexStorage(sqlite, ({ lockFd }) => runMaintenance({ operation: 'audit', sqlite, directory: sqlite, name, checkOnly }, lockFd, line => messages.push(line)));
  await assert.rejects(audit(true), /visible/);
  const before = await fs.stat(file);
  const result = await audit(false);
  assert.deepEqual(result.repaired, ['visible']);
  assert.equal((await fs.stat(file)).ino, before.ino);
  assert.deepEqual(read(db, 'INDEXED BY visible'), read(db, 'NOT INDEXED'));
  assert.deepEqual(read(db, 'INDEXED BY visible'), [21, 42, 55]);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  const original = new DatabaseSync(path.join(sqlite, result.evidence, name), { readOnly: true });
  try {
    assert.deepEqual(read(original, 'INDEXED BY visible'), [10, 20, 55]);
  } finally {
    original.close();
  }
  assert.deepEqual((await audit(false)).repaired, []);
  assert.match(messages.join(' '), /visible/);
});

import { auditStores } from '../src/codex-state/maintenance/schedule.mjs';
test('all retained copies are validated independently and unsafe inputs remain intact', { timeout: 15000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'copies-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sqlite = path.join(root, 'store');
  const file = 'future_17.sqlite';
  for (const dir of [sqlite, sqlite + '-forks/one/base', sqlite + '-forks/one/work']) {
    await fs.mkdir(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, file));
    db.exec('CREATE TABLE future(id TEXT PRIMARY KEY)');
    db.close();
  }
  await fs.writeFile(path.join(sqlite, 'other_3.sqlite'), 'damaged');
  const warnings = [];
  const results = await auditStores({ sqlite, warn: line => warnings.push(line) });
  assert.deepEqual(
    results.filter(row => !row.error).map(row => row.copy),
    ['host', 'one/base', 'one/work']
  );
  assert.equal(results.filter(row => row.error).length, 1);
  assert.equal(await fs.readFile(path.join(sqlite, 'other_3.sqlite'), 'utf8'), 'damaged');
  assert.match(warnings.join(' '), /host other_3.sqlite/);
});

import { forkPaths, prepareTaskDatabases, mergeTaskDatabases } from '../src/codex-state/forks.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-settlement-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sqlite = path.join(root, 'db');
  await fs.mkdir(sqlite);
  return { sqlite, sessionId: 'case', env: {} };
}
const name = 'state_5.sqlite';
function execute(directory, sql, file = name) {
  const db = new DatabaseSync(path.join(directory, file));
  try {
    db.enableDefensive?.(false);
    db.exec(sql);
  } finally {
    db.close();
  }
}
const stale = `CREATE TABLE threads(id INTEGER PRIMARY KEY,stamp INTEGER,old INTEGER);
 INSERT INTO threads VALUES(5456,21,10),(5460,42,20);
 CREATE INDEX visible ON threads(old);
 PRAGMA writable_schema=ON;
 UPDATE sqlite_schema SET sql='CREATE INDEX visible ON threads(stamp)' WHERE name='visible';
 PRAGMA writable_schema=OFF;
 PRAGMA schema_version=123;`;
for (const first of [true, false]) {
  test('settlement repairs stale indexes before ' + (first ? 'first publication' : 'using any copy in the merge'), async t => {
    const options = await fixture(t);
    if (!first) execute(options.sqlite, stale);
    const work = await prepareTaskDatabases(options);
    if (first) execute(work, stale);
    execute(work, 'INSERT INTO threads VALUES(5461,55,55)');
    const messages = [];
    await mergeTaskDatabases({ ...options, warn: line => messages.push(line) });
    const db = new DatabaseSync(path.join(options.sqlite, name), { readOnly: true });
    t.after(() => db.close());
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(
      db
        .prepare('SELECT stamp FROM threads INDEXED BY visible ORDER BY stamp')
        .all()
        .map(r => r.stamp),
      [21, 42, 55]
    );
    assert.equal(messages.filter(line => line.includes('rebuilt and verified')).length, first ? 1 : 3);
  });
}

test('a changed constraint retains its baseline while an independent store with a new lookup index settles', async t => {
  const options = await fixture(t);
  const other = 'turn_metadata_1.sqlite';
  for (const file of [name, other]) execute(options.sqlite, 'CREATE TABLE items(id INTEGER PRIMARY KEY,n INTEGER)', file);
  const work = await prepareTaskDatabases(options);
  execute(work, 'CREATE UNIQUE INDEX enforce_unique ON items(n); INSERT INTO items VALUES(1,8)');
  execute(work, 'INSERT INTO items VALUES(2,9)', other);
  execute(options.sqlite, 'CREATE INDEX by_value ON items(n)', other);
  await assert.rejects(mergeTaskDatabases(options), /enforce_unique/);
  const baseline = forkPaths(options.sqlite, options.sessionId).baseline;
  const count = (dir, file) => {
    const db = new DatabaseSync(path.join(dir, file), { readOnly: true });
    try {
      return db.prepare('SELECT count(*) n FROM items').get().n;
    } finally {
      db.close();
    }
  };
  assert.equal(count(options.sqlite, other), 1);
  assert.equal(count(baseline, name), 0);
  assert.equal(count(work, name), 1);
  execute(work, 'DROP INDEX enforce_unique');
  await mergeTaskDatabases(options);
  assert.equal(count(options.sqlite, name), 1);
  assert.equal(count(options.sqlite, other), 1);
});

for (const [cause, ledger] of [
  ['incomplete migration', "CREATE TABLE _sqlx_migrations(version INTEGER PRIMARY KEY, success BOOLEAN, checksum BLOB); INSERT INTO _sqlx_migrations VALUES(1,0,x'ff')"],
  ['missing migration field checksum', 'CREATE TABLE _sqlx_migrations(version INTEGER PRIMARY KEY, success BOOLEAN, fingerprint BLOB)'],
]) {
  test('a first database with ' + cause + ' remains isolated', async t => {
    const options = await fixture(t);
    const work = await prepareTaskDatabases(options);
    execute(work, 'CREATE TABLE future(id INTEGER PRIMARY KEY); ' + ledger);
    await assert.rejects(mergeTaskDatabases(options), error => error.code === 'SCHEMA_MISMATCH' && error.message.includes(cause));
    await assert.rejects(fs.stat(path.join(options.sqlite, name)), { code: 'ENOENT' });
    await fs.stat(path.join(work, name));
  });
}
