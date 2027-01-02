/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { cp, mkdir, mkdtemp, readdir, readFile, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexStatePaths } from '../src/codex-state/shared.mjs';
import { prepareTaskDatabases, mergeTaskDatabases } from '../src/codex-state/forks.mjs';
import { privateAttempt } from '../src/codex-state/private.mjs';
import { confirmedRemoval } from '../src/codex-state/receipt.mjs';
import { getDockerIsolationAuthMounts } from '../src/lib/docker/isolation/mounts.mjs';
import { availableBytes } from '../src/lib/resources/fragment.mjs';
import { filesystems } from '../src/host-metrics/sample.mjs';

test('a 1 MiB transfer size on a 4 KiB host bind cannot inflate free space', async () => {
  const stats = { bsize: 1048576, frsize: 4096, blocks: 4000000, bfree: 2500000, bavail: 2314731, files: 10, ffree: 5 };
  const { volumes } = await filesystems({ database: '/path' }, async () => [{ dev: 1 }, stats]);
  assert.equal(volumes[0].availableBytes, stats.bavail * 4096);
  assert.equal(availableBytes(stats), stats.bavail * 4096);
  assert.throws(() => availableBytes({ ...stats, frsize: 0 }));
  assert.throws(() => availableBytes({ ...stats, bavail: 5000000 }));
});

test('separate owners get empty mounts, private WAL imports and verified replay with no global history', { timeout: 20000 }, async t => {
  const homeDir = await mkdtemp(join(tmpdir(), 'private-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const { sqlite } = codexStatePaths(homeDir);
  await mkdir(sqlite, { recursive: true });
  await writeFile(join(sqlite, 'state_5.sqlite'), 'host sentinel');
  const env = { HIVE_MIND_CODEX_SQLITE_MODE: 'changes' };
  const start = (sessionId, owner) => prepareTaskDatabases({ sqlite, sessionId, env, owner });
  await assert.rejects(start('missing'), { code: 'UNSAFE_STORAGE' });
  const ids = ['one', 'two'];
  const paths = await Promise.all(ids.map((id, i) => start(id, i + 1)));
  for (const [i, work] of paths.entries()) {
    const sessionId = ids[i],
      owner = i + 1;
    assert.deepEqual(await readdir(work), []);
    const { data, archive, store } = await privateAttempt(sqlite, sessionId, owner);
    await assert.rejects(privateAttempt(sqlite, sessionId, 3 - owner), { code: 'UNSAFE_STORAGE' });
    const mounts = await getDockerIsolationAuthMounts({ homeDir, sessionId, owner, env, tool: 'codex', useRouter: true, ghRouted: true, gitConfig: {}, existsSync: async () => true });
    assert.equal(mounts.filter(m => m.source === work || m.source.startsWith(data + '/')).length, 6);
    assert.ok(!mounts.some(m => m.source === sqlite || m.source.startsWith(archive) || m.source.startsWith(paths[1 - i])));
    const database = join(work, 'state_5.sqlite');
    const db = new DatabaseSync(database);
    db.exec('PRAGMA journal_mode=WAL;CREATE TABLE events(id INTEGER PRIMARY KEY,value TEXT);');
    db.prepare('INSERT INTO events VALUES(1,?)').run(sessionId);
    await writeFile(join(data, 'sessions', 'transcript'), sessionId);
    await writeFile(join(data, 'output', 'generated'), sessionId);
    const lateFiles = ['sessions/2027/01/02/rollout.jsonl', 'archived_sessions/rollout.jsonl', 'thread-writer-locks/writer', 'rollout-migrations/journal', 'output/generated_images/image.png', 'output/history.jsonl', 'output/session_index.jsonl'];
    const merge = retain => mergeTaskDatabases({ sqlite, sessionId, retain });
    try {
      await symlink(sqlite, join(data, 'output', 'escape'));
      await assert.rejects(merge(true), { code: 'UNSAFE_STORAGE' });
      await rm(join(data, 'output', 'escape'));
      await assert.rejects(mergeTaskDatabases({ sqlite, sessionId, owner: 3 - owner }), { code: 'UNSAFE_STORAGE' });
      assert.ok(await merge(true));
      await cp(data, join(archive, '.import-ABC123'), { recursive: true });
      await mkdir(join(archive, '.import-DEF456'));
      assert.ok(await merge(true));
      assert.deepEqual(
        (await readdir(archive)).filter(name => name.startsWith('.import-')),
        ['.import-DEF456']
      );
      // Recreate a stopped writer whose final transaction only reached the WAL.
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const checkpoint = await readFile(database);
      db.prepare('INSERT INTO events VALUES(2,?)').run(sessionId);
      assert.deepEqual(await readFile(database), checkpoint);
      const wal = await readFile(database + '-wal');
      assert.ok(wal.length > 32);
      db.close();
      await writeFile(database, checkpoint);
      await writeFile(database + '-wal', wal);
      for (const file of lateFiles) {
        await mkdir(join(data, file, '..'), { recursive: true });
        await writeFile(join(data, file), sessionId + file);
      }
    } finally {
      if (db.isOpen) db.close();
    }
    assert.ok(await merge(false));
    await assert.rejects(readdir(work), { code: 'ENOENT' });
    const receipt = JSON.parse(await readFile(join(archive, 'receipt.json')));
    assert.equal(await readFile(join(archive, receipt.digest, 'output', 'generated'), 'utf8'), sessionId);
    assert.equal(await readFile(join(archive, receipt.digest, 'sessions', 'transcript'), 'utf8'), sessionId);
    for (const file of lateFiles) assert.equal(await readFile(join(archive, receipt.digest, file), 'utf8'), sessionId + file);
    const host = new DatabaseSync(join(store, 'state_5.sqlite'), { readOnly: true });
    try {
      assert.equal(host.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepEqual(
        host
          .prepare('SELECT value FROM events ORDER BY id')
          .all()
          .map(row => row.value),
        [sessionId, sessionId]
      );
    } finally {
      host.close();
    }
    await assert.rejects(start(sessionId, owner), { code: 'EEXIST' });
    await assert.rejects(prepareTaskDatabases({ sqlite, sessionId, env: {} }), /Private Codex attempt/);
    assert.equal(await confirmedRemoval(sqlite, sessionId, undefined, owner), true);
    assert.equal(await confirmedRemoval(sqlite, sessionId, undefined, 3 - owner), false);
    await writeFile(join(archive, receipt.digest, 'output', 'generated'), 'corrupted');
    assert.equal(await confirmedRemoval(sqlite, sessionId, undefined, owner), false);
  }
  assert.equal(await readFile(join(sqlite, 'state_5.sqlite'), 'utf8'), 'host sentinel');
});

import { prepareDockerIsolationHostPaths } from '../src/lib/docker/isolation/mounts.mjs';
test('real host projection separates native and routed credentials from task history', async t => {
  const homeDir = await mkdtemp(join(tmpdir(), 'private-projection-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const { sqlite } = codexStatePaths(homeDir);
  for (const useRouter of [true, false]) {
    const options = { homeDir, useRouter, owner: 123, sessionId: useRouter ? 'router' : 'native', tool: 'codex', env: { HIVE_MIND_CODEX_SQLITE_MODE: 'changes' }, ghRouted: true, gitConfig: {} };
    await prepareDockerIsolationHostPaths(options);
    const mounts = await getDockerIsolationAuthMounts(options);
    const { root } = await privateAttempt(sqlite, options.sessionId, options.owner);
    assert.equal(mounts.filter(m => m.source.startsWith(root + '/')).length, 6);
    assert.ok(!mounts.some(m => m.source === sqlite || m.source === join(homeDir, '.codex', 'sessions')));
    await assert.rejects(getDockerIsolationAuthMounts({ ...options, owner: 456 }));
  }
});
