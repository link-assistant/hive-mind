// node --max-old-space-size=96 experiments/issue-4471-history.mjs [--large]
// Only synthetic records in a private, disposable home. Fixed upper bounds.
import process from 'node:process';
import console from 'node:console';
import { setInterval, setTimeout, clearTimeout, clearInterval } from 'node:timers';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, statfs, stat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { codexStatePaths } from '../src/codex-state/shared.mjs';
import { mergeTaskDatabases, prepareTaskDatabases } from '../src/codex-state/forks.mjs';

const large = process.argv.includes('--large');
const root = await mkdtemp(join(tmpdir(), 'settlement-'));
const { sqlite } = codexStatePaths(root);
const metadata = 'turn_metadata_1.sqlite',
  history = 'thread_history_1.sqlite';
const count = large ? 132000 : 128;
const tasks = ['first', 'second'];
const handles = new Set();
function open(dir, name) {
  const db = new DatabaseSync(join(dir, name));
  db.exec('PRAGMA hard_heap_limit=67108864; PRAGMA temp_store=FILE; PRAGMA cache_size=-2048; PRAGMA journal_mode=WAL');
  handles.add(db);
  return db;
}
function close() {
  for (const db of handles) db.close();
  handles.clear();
}
let indexed = 0;
const warn = message => {
  if (message.includes('mapped-baseline-index')) indexed++;
  if (message.includes('mapped-baseline-scan')) process.exitCode = 1;
  console.log(message);
};
const timings = [];
const settle = (sessionId, retain) =>
  mergeTaskDatabases({
    sqlite,
    sessionId,
    retain,
    verbose: true,
    warn,
    onTiming: row => {
      timings.push(row);
      console.log(JSON.stringify(row));
    },
  });
try {
  const { bavail, frsize, bsize } = await statfs(root);
  assert.ok(bavail * (frsize ?? bsize) > (large ? 24 : 1) * 1024 ** 3);
  await mkdir(sqlite, { recursive: true, mode: 0o700 });
  open(sqlite, history).exec(`CREATE TABLE items(id TEXT PRIMARY KEY,data BLOB);
 WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<${count}) INSERT INTO items SELECT x,zeroblob(8050) FROM n`);
  open(sqlite, metadata).exec('CREATE TABLE turns(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT); CREATE TABLE facts(turn INTEGER REFERENCES turns(id),ordinal INTEGER,fact_index INTEGER,value BLOB,PRIMARY KEY(turn,ordinal,fact_index));');
  close();
  for (const name of [history, metadata]) console.log('initial', name, (await stat(join(sqlite, name))).size);
  const inputs = [];
  for (const sessionId of tasks) {
    const work = await prepareTaskDatabases({ sqlite, sessionId, env: { HIVE_MIND_CODEX_SQLITE_MODE: 'fork' } });
    const db = open(work, metadata);
    db.prepare('INSERT INTO turns VALUES(1,?)').run(sessionId);
    db.exec('WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<105717) INSERT INTO facts SELECT 1,x/10,x%10,zeroblob(68) FROM n');
    open(work, history).prepare('INSERT INTO items VALUES(?,?)').run(sessionId, 'history');
    inputs.push(db);
    console.log('metadata', db.prepare('SELECT page_count*page_size AS bytes FROM pragma_page_count,pragma_page_size').get());
  }
  let last = Date.now(),
    max = 0,
    ticks = 0;
  const pulse = setInterval(() => {
    const now = Date.now();
    max = Math.max(max, now - last);
    last = now;
    ticks++;
  }, 20);
  try {
    const both = Promise.allSettled(tasks.map(id => settle(id, true)));
    const writer = setTimeout(() => inputs[1].exec('INSERT INTO facts VALUES(1,10572,1,zeroblob(68))'), 30);
    const results = await both;
    clearTimeout(writer);
    for (const r of results) if (r.status === 'rejected') throw r.reason;
    for (const db of inputs) db.exec("UPDATE facts SET value=x'10' WHERE ordinal=0 AND fact_index=0");
    for (const id of tasks) assert.ok(await settle(id, true));
    assert.ok(indexed > 0 && !process.exitCode);
    close();
    for (const id of tasks) assert.ok(await settle(id, false));
  } finally {
    clearInterval(pulse);
  }
  const host = open(sqlite, metadata);
  const total = host.prepare('SELECT count(*) AS n FROM facts').get().n;
  assert.equal(total, 211437);
  assert.equal(host.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(host.prepare('PRAGMA foreign_key_check').get(), undefined);
  assert.equal(open(sqlite, history).prepare('SELECT count(*) AS n FROM items').get().n, count + 2);
  assert.equal(host.prepare("SELECT count(*) AS n FROM facts WHERE value=x'10'").get().n, 2);
  console.log({ total, indexed, ticks, max, controllerPeakKiB: process.resourceUsage().maxRSS });
} finally {
  close();
  await rm(root, { recursive: true, force: true });
}
