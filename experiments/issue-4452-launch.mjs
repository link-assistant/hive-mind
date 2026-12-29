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

import { readCgroupMemory } from '../src/lib/cli/solve/resource-diagnostics.mjs';
import { observeMemory, warningBody } from '../src/lib/sessions/memory-report.mjs';

const execute = promisify(execFile);
const daemon = process.argv.includes('--daemon');
const image = process.env.HIVE_HANDOVER_IMAGE;
const parent = daemon ? process.env.HIVE_HANDOVER_PARENT : tmpdir();
if (daemon) assert.ok(image && parent);
const run = ['run', '--pull=never', '--network', 'none', '--cap-drop', 'ALL', '--ulimit', 'data=1073741824:1073741824', '--ulimit', 'stack=8388608:8388608', '--pids-limit', '64'];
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

// Only run this finite workload in a new, memory-limited cgroup. Require
// the kernel's own bound before touching one 48 MiB block. No host paths,
// swap allowance, background allocator or repeat loop.
const block = 'dd if=/dev/zero of=/dev/null bs=48M count=1';
const verify = 'ulimit -d 65536 && cd /sys/fs/cgroup && [ "$(cat memory.max)" = 33554432 ] && [ "$(cat memory.swap.max)" = 0 ] && [ "$(cat memory.oom.group)" = 0 ] || exit 125';
// Keep the launcher alive to collect evidence before the cgroup disappears.
// Only the foreground application runs between setup and wait.
const supervised = block + '; [ "$?" = 137 ] || exit 1; cat memory.max memory.current memory.peak memory.events || exit 1';
const cases = [
  { name: 'child with a surviving parent', task: supervised, code: 0 },
  { name: 'main application', task: supervised + '; exit 137', code: 137 },
  { name: 'PID 1', task: 'exec ' + block, code: 137, direct: true },
];

function checkSupervised(log, exitCode) {
  const [max, current, peak, ...events] = log.trim().split('\n');
  const files = { 'memory.max': max, 'memory.current': current, 'memory.peak': peak, 'memory.events': events.join('\n') };
  const cgroupMemory = readCgroupMemory(path => {
    if (path === '/proc/self/cgroup') return '0::/';
    return files[path.replace(/^\/sys\/fs\/cgroup\//, '')];
  }, 'linux');
  assert.equal(cgroupMemory.oomKills, 1);
  assert.equal(cgroupMemory.limitBytes, 33554432);
  assert.ok(cgroupMemory.peakBytes > 0);
  if (exitCode === 137) {
    const item = observeMemory({ memoryKillBaseline: 0 }, { exitCode, cgroupMemory, exitEvidence: { mainOom: true } }, { exitCode });
    assert.equal(item.delta, 1);
    assert.match(warningBody(item), /terminated the main process/);
    return;
  }
  const session = { memoryKillBaseline: 0 };
  const observation = observeMemory(session, { cgroupMemory, exitCode: 0 }, { exitCode: 0 });
  assert.equal(observation.delta, 1);
  assert.equal(observation.main, false);
  assert.match(warningBody(observation), /session finished successfully/);
  assert.equal(observeMemory({ memoryKillBaseline: 1 }, { cgroupMemory }), null);
}

if (!daemon)
  test('bounded kill fixture parses cgroup events and preserves a successful parent', async () => {
    for (const { task } of cases) await execute('sh', ['-n', '-c', verify + '; ' + task]);
    for (const code of [0, 137]) checkSupervised('33554432\n983040\n33554432\noom 1\noom_kill 1\n', code);
    checkDirect(137, false);
    checkDirect(137, true);
  });
// Docker can miss an OOM when PID 1 dies immediately. A bare 137 cannot
// substitute for a missing event, even under this controlled workload.
function checkDirect(exitCode, oomKilled) {
  const item = observeMemory({}, { exitCode, exitEvidence: { mainOom: oomKilled } }, { exitCode });
  if (!oomKilled) assert.equal(item, null);
  else assert.match(warningBody(item), /terminated the main process/);
}

if (daemon && run.includes('--memory'))
  for (const { name, task, code, direct } of cases) {
    test(direct ? 'check the Docker evidence after bounded PID 1 exit' : 'one bounded Docker cgroup kill of the ' + name, async t => {
      const { stdout } = await execute('docker', ['run', '--pull=never', '--detach', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--cgroupns', 'private', '--memory', '32m', '--memory-swap', '32m', '--pids-limit', '12', '--ulimit', 'stack=4194304:4194304', '--entrypoint', 'sh', image, '-c', verify + '; ' + task]);
      const id = stdout.trim();
      assert.match(id, /^[0-9a-f]{64}$/);
      t.after(() => execute('docker', ['rm', '-f', id]));
      const exitCode = Number((await execute('docker', ['wait', id])).stdout.trim());
      const { stdout: log, stderr } = await execute('docker', ['logs', id]);
      assert.equal(exitCode, code, stderr);
      if (!direct) return checkSupervised(log, exitCode);
      const state = JSON.parse((await execute('docker', ['inspect', '--format', '{{json .State}}', id])).stdout);
      assert.equal(typeof state.OOMKilled, 'boolean');
      t.diagnostic('Direct PID 1 exit ' + exitCode + ' Docker OOMKilled ' + state.OOMKilled);
      checkDirect(exitCode, state.OOMKilled);
    });
  }
