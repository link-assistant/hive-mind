import process from 'node:process';
import console from 'node:console';
// Run with node --expose-gc --max-old-space-size=64. Disposable fixed-size
// history, real storage lock, and a fresh maintenance child per operation.
import { mkdtemp, rm, readdir, mkdir, stat, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { mergeTaskDatabases, prepareTaskDatabases } from '../src/codex-state/forks.mjs';
import { codexStatePaths } from '../src/codex-state/shared.mjs';

const homeDir = await mkdtemp(join(tmpdir(), 'settlement-'));
const { sqlite } = codexStatePaths(homeDir);
const cycles = Number(process.argv[2] || 30);
const control = process.argv.includes('--control');
const errors = process.argv.includes('--errors');
let peak = 0;
let recovered = 0;
const warn = message => {
  const match = /maxRSSKiB=(\d+)/.exec(message);
  if (match) peak = Math.max(peak, Number(match[1]));
};
function database(directory, operation) {
  const db = new DatabaseSync(join(directory, 'facts_1.sqlite'));
  try {
    return operation(db);
  } finally {
    db.close();
  }
}
const set = (dir, n) => database(dir, db => db.prepare('UPDATE facts SET revision=? WHERE id=1').run(n));
try {
  assert(Number.isInteger(cycles) && cycles >= 1 && cycles <= 300);
  process.env.HIVE_MIND_STATE_DIR = join(homeDir, 'state');
  await mkdir(sqlite, { recursive: true });
  database(sqlite, db => db.exec('PRAGMA journal_mode=WAL; CREATE TABLE facts(id INTEGER PRIMARY KEY,revision INTEGER,data BLOB); INSERT INTO facts VALUES(1,0,zeroblob(65536));'));
  for (let i = 1; i <= cycles; i++) {
    const sessionId = 'fixture-' + i;
    if (control) set(sqlite, i);
    else {
      const work = await prepareTaskDatabases({ sqlite, sessionId, warn, env: { HIVE_MIND_CODEX_SQLITE_DEBUG: '1' } });
      set(work, i);
      const merge = () => mergeTaskDatabases({ sqlite, sessionId, verbose: true, warn });
      if (errors && i % 5 === 0) {
        const orphan = join(work, 'lost_1.sqlite-wal');
        await writeFile(orphan, 'synthetic', { flag: 'wx' });
        await assert.rejects(merge(), /Orphaned Codex SQLite sidecar/);
        await rm(orphan);
        recovered++;
      }
      assert.ok(await merge());
      assert.equal(await merge(), false);
      assert.deepEqual(await readdir(sqlite + '-forks'), []);
    }
    const rows = database(sqlite, db => db.prepare('SELECT id,revision,length(data) bytes FROM facts').all());
    assert.deepEqual(
      rows.map(row => ({ ...row })),
      [{ id: 1, revision: i, bytes: 65536 }]
    );
    assert(!(await readdir(sqlite)).some(name => name.startsWith('merge-') || name.endsWith('-wal')));
    if (i % 10 === 0 || i === cycles) {
      globalThis.gc?.();
      const { rss, heapUsed } = process.memoryUsage();
      const fds = (await readdir('/dev/fd')).length;
      const children = process.getActiveResourcesInfo().filter(type => type === 'ProcessWrap').length;
      assert.equal(children, 0);
      console.log(JSON.stringify({ i, control, recovered, rss, heapUsed, fds, peakKiB: peak, bytes: (await stat(join(sqlite, 'facts_1.sqlite'))).size, children, exitListeners: process.listenerCount('exit') }));
    }
  }
} finally {
  await rm(homeDir, { recursive: true, force: true });
}
