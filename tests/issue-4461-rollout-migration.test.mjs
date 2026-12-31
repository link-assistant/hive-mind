/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { migrateLegacyCodexRolloutPaths } from '../src/codex-state/migrate-rollout-paths.mjs';
import { codexStatePaths } from '../src/codex-state/shared.mjs';

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-rollout-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { sqlite } = codexStatePaths(home);
  await fs.mkdir(sqlite, { recursive: true, mode: 0o700 });
  const database = (name, ddl = 'CREATE TABLE threads(extra TEXT DEFAULT "unknown", rollout_path TEXT UNIQUE)') => {
    const db = new DatabaseSync(path.join(sqlite, name));
    t.after(() => db.close());
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(ddl);
    return db;
  };
  const before = path.join(home, '.hive-mind', 'codex-execution');
  const after = path.join(home, '.codex', '.hive-mind-execution');
  return { home, sqlite, database, before, after };
}

test('rebases each retained state version, preserving unknown columns and unrelated databases', async t => {
  const { home, database, before, after } = await fixture(t);
  const a = database('state_5.sqlite');
  const b = database('state_12.sqlite');
  database('thread_history_3.sqlite', 'CREATE TABLE events(id INTEGER)');
  a.prepare('INSERT INTO threads(rollout_path) VALUES (?)').run(before + '/sessions/old');
  b.prepare('INSERT INTO threads(rollout_path) VALUES (?), (?)').run(before + '/archived_sessions/new', before + '/sessions-copy/other');
  assert.equal(await migrateLegacyCodexRolloutPaths(home), 2);
  assert.equal(await migrateLegacyCodexRolloutPaths(home), 0);
  assert.deepEqual(
    b
      .prepare('SELECT * FROM threads ORDER BY rowid')
      .all()
      .map(row => [row.extra, row.rollout_path]),
    [
      ['unknown', after + '/archived_sessions/new'],
      ['unknown', before + '/sessions-copy/other'],
    ]
  );
});

test('detects an incompatible path column before touching earlier versions', async t => {
  const { home, database, before } = await fixture(t);
  const first = database('state_5.sqlite');
  first.prepare('INSERT INTO threads(rollout_path) VALUES (?)').run(before + '/sessions/old');
  database('state_6.sqlite', 'CREATE TABLE threads(rollout_path BLOB)');
  await assert.rejects(migrateLegacyCodexRolloutPaths(home), /state_6.sqlite.*rollout_path.*BLOB/);
  assert.equal(first.prepare('SELECT rollout_path FROM threads').get().rollout_path, before + '/sessions/old');
});

test('rolls back both directory changes on a uniqueness conflict and rejects linked files', async t => {
  const { home, database, sqlite, before, after } = await fixture(t);
  const db = database('state_8.sqlite');
  db.prepare('INSERT INTO threads(rollout_path) VALUES (?), (?), (?)').run(before + '/sessions/old', before + '/archived_sessions/new', after + '/archived_sessions/new');
  await assert.rejects(migrateLegacyCodexRolloutPaths(home), /UNIQUE/);
  assert.equal(db.prepare('SELECT rollout_path FROM threads WHERE rowid=1').get().rollout_path, before + '/sessions/old');
  await fs.symlink('state_8.sqlite', path.join(sqlite, 'state_9.sqlite'));
  await assert.rejects(migrateLegacyCodexRolloutPaths(home), /state_9.sqlite/);
});

test('refuses side effects from future triggers and unsafe sidecars', async t => {
  const { home, database, sqlite, before } = await fixture(t);
  const db = database('state_17.sqlite');
  db.prepare('INSERT INTO threads(rollout_path) VALUES (?)').run(before + '/sessions/old');
  db.exec("CREATE TRIGGER future AFTER UPDATE ON threads BEGIN UPDATE threads SET extra = 'changed'; END;");
  await assert.rejects(migrateLegacyCodexRolloutPaths(home), /additional writes/);
  assert.equal(db.prepare('SELECT extra FROM threads').get().extra, 'unknown');
  db.exec('DROP TRIGGER future; CREATE TRIGGER skip BEFORE UPDATE ON threads BEGIN SELECT RAISE(IGNORE); END;');
  await assert.rejects(migrateLegacyCodexRolloutPaths(home), /Incomplete rollout/);
  await fs.symlink('other', path.join(sqlite, 'state_17.sqlite-journal'));
  await assert.rejects(migrateLegacyCodexRolloutPaths(home), /sidecar/);
});
