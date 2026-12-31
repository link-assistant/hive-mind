// Disposable profiles only. Use a local Responses fixture as in issue-4248.
import process from 'node:process';
import console from 'node:console';
import { URL } from 'node:url';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { migrateLegacyCodexRolloutPaths } from '../../src/codex-state/migrate-rollout-paths.mjs';
import { codexStatePaths } from '../../src/codex-state/shared.mjs';
import { definitions } from '../../src/codex-state/schema.mjs';
import { prepareTaskDatabases, mergeTaskDatabases } from '../../src/codex-state/forks.mjs';

const run = promisify(execFile);
const [current, version, previous] = process.argv.slice(2);
assert.ok(current && version);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stock-schema-'));
// The native CLI initializes its projection stores in the background. An
// instant synthetic response can let exec exit before migrations finish.
// Hold only the first turn of each new or upgraded host, keeping the strict
// post-exit inventory comparison as the compatibility verdict.
function initialized(file) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name!='_sqlx_migrations' LIMIT 1").get());
  } catch (error) {
    // A still-absent or locked file is expected during the first turn.
    if (![5, 6, 14].includes(error.errcode & 255)) throw error;
    return false;
  } finally {
    db?.close();
  }
}
let initializing;
let calls = 0;
const server = createServer(async (request, response) => {
  request.resume();
  if (request.method !== 'POST' || request.url !== '/v1/responses' || calls >= 64) {
    response.writeHead(404);
    response.end();
    return;
  }
  calls++;
  if (initializing) {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (initializing.every(initialized)) break;
      await delay(50);
    }
  }
  response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' });
  for (const [type, value] of [
    ['response.created', { response: { id: 'offline' + calls } }],
    ['response.output_item.done', { item: { type: 'message', role: 'assistant', phase: 'final_answer', id: 'synthetic' + calls, content: [{ type: 'output_text', text: 'fixture complete' }] } }],
    ['response.completed', { response: { id: 'offline' + calls, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }],
  ])
    response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...value }) + '\n\n');
  response.end();
});

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 24);
async function inspect(sqlite) {
  const schema = {};
  for (const name of (await fs.readdir(sqlite)).filter(name => name.endsWith('.sqlite')).sort()) {
    const db = new DatabaseSync(path.join(sqlite, name), { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
      const objects = definitions(db, 'main');
      const migration = objects.some(([, k]) => k === '_sqlx_migrations') ? db.prepare('SELECT version,success,hex(checksum) AS checksum FROM _sqlx_migrations ORDER BY version').all() : [];
      assert.ok(migration.every(row => row.success === 1));
      schema[name] = { migrations: digest(migration), objects: Object.fromEntries(objects.map(([type, key, tokens]) => [type + ' ' + key, digest(tokens)])) };
    } finally {
      db.close();
    }
  }
  assert.ok(Object.keys(schema).length);
  return schema;
}
async function invoke(bin, profile, sqlite, id, stores) {
  const proxy = 'http://127.0.0.1:' + server.address().port;
  const env = { PATH: '/usr/bin:/bin', HOME: profile, CODEX_HOME: profile, CODEX_SQLITE_HOME: sqlite, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '127.0.0.1', TOKIO_WORKER_THREADS: '2', GIT_CONFIG_NOSYSTEM: '1' };
  const before = calls;
  const args = ['--data=536870912', '--stack=8388608', '--core=0', '--', bin, '--no-daemon', 'exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', ...(id ? ['resume', id] : []), 'synthetic prompt'];
  initializing = stores?.map(file => path.join(sqlite, file));
  const proc = run('prlimit', args, { env, cwd: profile, maxBuffer: 512 * 1024 });
  proc.child.stdin.end();
  const result = await proc;
  assert.match(result.stdout, /fixture complete/u);
  assert.equal(calls, before + 1);
  const thread = result.stdout
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
    .find(obj => obj.type === 'thread.started')?.thread_id;
  assert.ok(thread);
  if (id) assert.equal(thread, id);
  return thread;
}
async function verifyRolloutMigration(dir, sqlite, id) {
  const home = path.dirname(dir);
  const states = (await fs.readdir(sqlite)).filter(file => /^state_\d+\.sqlite$/.test(file));
  assert.equal(states.length, 1);
  const file = path.join(sqlite, states[0]);
  const db = new DatabaseSync(file);
  let original;
  try {
    original = db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(id).rollout_path;
    const relative = path.relative(dir, original);
    assert.ok(relative.startsWith('sessions/'));
    const legacy = path.join(home, '.hive-mind', 'codex-execution', relative);
    assert.equal(db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(legacy, id).changes, 1);
  } finally {
    db.close();
  }
  assert.equal(await migrateLegacyCodexRolloutPaths(home), 1);
  assert.equal(await migrateLegacyCodexRolloutPaths(home), 0);
  const migrated = new DatabaseSync(file, { readOnly: true });
  try {
    const row = migrated.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(id);
    assert.equal(await fs.realpath(row.rollout_path), original);
  } finally {
    migrated.close();
  }
}
async function profileFor(name) {
  const dir = path.join(root, name, '.codex');
  const { sqlite } = codexStatePaths(path.dirname(dir));
  await fs.mkdir(sqlite, { recursive: true });
  await fs.writeFile(path.join(dir, 'config.toml'), 'model = "gpt-5.4"\nmodel_provider = "offline"\n[model_providers.offline]\nname = "Offline"\nwire_api = "responses"\nrequires_openai_auth = false\nbase_url = "http://127.0.0.1:' + server.address().port + '/v1"\n[analytics]\nenabled = false\n[features]\nplugins = false\nremote_plugin = false\napps = false\nmemories = false\nexternal_agent_memory_import = false\n');
  return { dir, sqlite };
}
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const expected = JSON.parse(await fs.readFile(new URL('./stock-cli/schema.json', import.meta.url)));
  const binaryVersion = await run(current, ['--version'], { cwd: root, env: { HOME: root, PATH: '/usr/bin:/bin' } });
  assert.equal(binaryVersion.stdout.trim(), 'codex-cli ' + version);
  const { dir, sqlite } = await profileFor('fresh');
  const stores = Object.keys(expected.schema);
  const id = await invoke(current, dir, sqlite, undefined, stores);
  await verifyRolloutMigration(dir, sqlite, id);
  const schema = await inspect(sqlite);
  const info = { version, schema };
  if (process.env.SCHEMA_REPORT) await fs.writeFile(process.env.SCHEMA_REPORT, JSON.stringify(info, null, 2) + '\n');
  assert.deepEqual(info, expected, 'Review native schema differences and update the fixture and migration decision before accepting this version.');
  const opts = { sqlite, sessionId: 'concurrent' };
  const work = await prepareTaskDatabases(opts);
  const task = await invoke(current, dir, work);
  await invoke(current, dir, sqlite, id);
  await mergeTaskDatabases(opts);
  await invoke(current, dir, sqlite, task);
  assert.deepEqual(await inspect(sqlite), schema);
  if (previous) {
    const old = await profileFor('upgrade');
    const supported = JSON.parse(await fs.readFile(new URL('./stock-cli/previous.json', import.meta.url)));
    const previousVersion = await run(previous, ['--version'], { cwd: root, env: { HOME: root, PATH: '/usr/bin:/bin' } });
    assert.equal(previousVersion.stdout.trim(), 'codex-cli ' + supported.version);
    const legacy = await invoke(previous, old.dir, old.sqlite, undefined, Object.keys(supported.schema));
    await verifyRolloutMigration(old.dir, old.sqlite, legacy);
    const prior = await inspect(old.sqlite);
    const retained = { sqlite: old.sqlite, sessionId: 'legacy' };
    const fork = await prepareTaskDatabases(retained);
    await invoke(previous, old.dir, fork);
    await invoke(current, old.dir, old.sqlite, legacy, stores);
    const upgraded = await inspect(old.sqlite);
    const changes = {};
    for (const file of new Set([...Object.keys(prior), ...Object.keys(schema)])) {
      const before = prior[file]?.objects ?? {};
      const after = schema[file]?.objects ?? {};
      changes[file] = { changed: [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => before[key] !== after[key]), migrationsChanged: prior[file]?.migrations !== schema[file]?.migrations };
    }
    console.log(supported.version + ' to ' + version, JSON.stringify(changes));
    if (process.env.SCHEMA_REPORT) await fs.writeFile(process.env.SCHEMA_REPORT, JSON.stringify({ ...info, previous: supported.version, prior, changes }, null, 2) + '\n');
    assert.deepEqual(prior, supported.schema);
    assert.deepEqual(upgraded, schema);
    if (digest(prior) !== digest(schema)) {
      await assert.rejects(mergeTaskDatabases(retained), /incompatible Codex schemas|migration|schema mismatch/i);
      assert.deepEqual(await inspect(fork), prior);
    } else await mergeTaskDatabases(retained);
    assert.deepEqual(await inspect(old.sqlite), upgraded);
  }
  console.log('fresh, fork and resume passed', version, digest(schema));
} finally {
  server.close();
  await fs.rm(root, { recursive: true, force: true });
}
