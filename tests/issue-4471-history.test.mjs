/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeDatabase } from '../src/codex-state/merge.mjs';
import { sameSnapshot } from '../src/codex-state/sqlite.mjs';

test('a WAL snapshot equal to the checkpoint skips writes but a later WAL record still merges', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = 'turn_metadata_1.sqlite';
  const sqlite = join(root, 'host');
  const work = join(root, 'work');
  const baseline = join(root, 'base');
  for (const dir of [sqlite, work, baseline]) await mkdir(dir);
  const connection = new DatabaseSync(join(work, name));
  try {
    connection.exec('PRAGMA journal_mode=WAL; CREATE TABLE facts(turn INTEGER, ordinal INTEGER, fact_index INTEGER, PRIMARY KEY(turn,ordinal,fact_index)); INSERT INTO facts VALUES(1,2,3)');
    const stages = [];
    const run = async () =>
      mergeDatabase({
        name,
        sqlite,
        work,
        baseline,
        staging: await mkdtemp(join(root, 'merge-')),
        trace: (stage, ms) => {
          assert.ok(ms >= 0);
          stages.push(stage);
        },
      });
    assert.equal(await run(), true);
    assert.equal(await sameSnapshot(join(baseline, name), join(work, name)), false);
    stages.length = 0;
    assert.equal(await run(), false);
    assert.deepEqual(stages, ['snapshot', 'compare']);
    connection.exec('INSERT INTO facts VALUES(1,2,4)');
    assert.equal(await run(), true);
    assert.ok(stages.includes('integrity-work') && stages.includes('INSERT') && stages.includes('COMMIT'));
    const host = new DatabaseSync(join(sqlite, name), { readOnly: true });
    try {
      assert.deepEqual(
        host
          .prepare('SELECT fact_index FROM facts ORDER BY fact_index')
          .all()
          .map(row => row.fact_index),
        [3, 4]
      );
      assert.equal(host.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally {
      host.close();
    }
  } finally {
    connection.close();
  }
});
