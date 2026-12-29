// Run from the packaged mount fixture after the handover check. With no
// arguments use a local Node child and shell to check the same fixtures.
import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { forkPaths, mergeTaskDatabases, prepareTaskDatabases } from '../src/codex-state/forks.mjs';
import { copyDockerGitConfig } from '../src/lib/docker/isolation/git-config.mjs';
import { buildDockerStartGatedCommand, gatedFailure, preparationFailure } from '../src/lib/docker/isolation/start-gate.mjs';

const execute = promisify(execFile);
const daemon = process.argv.includes('--daemon');
const image = process.env.HIVE_HANDOVER_IMAGE;
const parent = daemon ? process.env.HIVE_HANDOVER_PARENT : tmpdir();
if (daemon) assert.ok(image && parent);
const run = ['run', '--pull=never', '--network', 'none', '--cap-drop', 'ALL', '--ulimit', 'data=536870912:536870912', '--ulimit', 'stack=8388608:8388608', '--pids-limit', '64'];
if (daemon) {
  const { peerMemoryArgs } = await import('/lib/mounted-native-runtime.mjs');
  run.push(...(await peerMemoryArgs({ docker: args => execute('docker', args), image, bytes: 128 * 1024 ** 2 })));
}

test('unreleased gate exits 124 before the Git copy and never runs the task', async t => {
  const name = 'unreleased-' + randomUUID();
  // Run every iteration without the five minutes of wall-clock sleeps.
  const command = 'sleep() { :; }; ' + buildDockerStartGatedCommand('echo unexpected-launch', name, { failClosed: true });
  if (!daemon) {
    await assert.rejects(execute('sh', ['-c', command]), { code: 124, stdout: '' });
    return;
  }
  const { stdout } = await execute('docker', [...run, '--detach', '--name', name, '--entrypoint', 'sh', image, '-c', command]);
  const id = stdout.trim();
  assert.match(id, /^[0-9a-f]{64}$/);
  t.after(() => execute('docker', ['rm', '-f', id]));
  assert.equal((await execute('docker', ['wait', id])).stdout.trim(), '124');
  assert.equal((await execute('docker', ['logs', id])).stdout, '');
  await assert.rejects(copyDockerGitConfig(id, { target: '/tmp/test.gitconfig' }), error => {
    assert.match(error.code, /^DOCKER_EXIT_\d+$/);
    const failure = gatedFailure({ stage: 'git-config', error }, 124, false);
    assert.equal(failure.stage, 'gate');
    assert.equal(failure.prior.code, error.code);
    assert.equal(failure.retryable, false);
    return true;
  });
});

test('an exclusive SQLite lock prevents launch until a single worker can commit and reconcile', async t => {
  const dir = await mkdtemp(join(parent, 'launch-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sqlite = join(dir, 'sqlite');
  await mkdir(sqlite, { mode: 0o700 });
  const sessionId = 'fork-' + randomUUID();
  const task = { sqlite, sessionId, env: {} };
  const file = join(sqlite, 'thread_history_1.sqlite');
  const writer = new DatabaseSync(file);
  try {
    writer.exec("CREATE TABLE history(id TEXT PRIMARY KEY); INSERT INTO history VALUES ('seed'); BEGIN EXCLUSIVE");
    await assert.rejects(prepareTaskDatabases(task), error => {
      assert.equal(preparationFailure('sqlite-fork', error, false).code, 'SQLITE_BUSY');
      return true;
    });
    await assert.rejects(stat(forkPaths(sqlite, sessionId).root), { code: 'ENOENT' });
  } finally {
    writer.close();
  }
  const work = await prepareTaskDatabases(task);
  await assert.rejects(prepareTaskDatabases(task), { code: 'EEXIST' });
  const child = `const db = new (require('node:sqlite').DatabaseSync)('thread_history_1.sqlite'); db.exec("INSERT INTO history VALUES ('worker')"); db.close();`;
  if (daemon) {
    await execute('docker', [...run, '--rm', '--user', process.getuid() + ':' + process.getgid(), '--mount', 'type=bind,src=' + work + ',dst=/work', '--workdir', '/work', '--entrypoint', 'node', image, '--max-old-space-size=64', '-e', child]);
  } else await execute(process.execPath, ['-e', child], { cwd: work });
  const other = new DatabaseSync(file);
  try {
    other.exec("INSERT INTO history VALUES ('parent')");
  } finally {
    other.close();
  }
  assert.equal(await mergeTaskDatabases(task), true);
  assert.equal(await mergeTaskDatabases(task), false);
  const check = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(
      check
        .prepare('SELECT id FROM history ORDER BY id')
        .all()
        .map(row => row.id),
      ['parent', 'seed', 'worker']
    );
    assert.equal(check.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    check.close();
  }
});
