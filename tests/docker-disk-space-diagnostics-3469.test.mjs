/**
 * @hive-mind-test-suite default
 *
 * Issue #3469: the bot log said only
 *
 *   [VERBOSE] isolation-runner: could not parse df output for Docker disk space
 *
 * which does not say which path was measured or what df answered, so a missing
 * data root could not be told apart from an unexpected df format.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { checkDockerDiskSpace, parseDfAvailableKb } from '../src/lib/docker/isolation/index.mjs';

const fakeDollar = answers => async () => () => async strings => {
  const command = strings.join('');
  const answer = answers.find(([prefix]) => command.startsWith(prefix))?.[1];
  if (answer instanceof Error) throw answer;
  return answer ?? { code: 0, stdout: '', stderr: '' };
};

const captureConsole = async fn => {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    return { result: await fn(), lines };
  } finally {
    console.log = original;
  }
};

test('parseDfAvailableKb reads the Available column and rejects anything else', () => {
  assert.equal(parseDfAvailableKb('Filesystem     1024-blocks     Used Available Capacity Mounted on\noverlay          202051056 53980028 148054644      27% /var/lib/docker\n'), 148054644);
  assert.equal(parseDfAvailableKb('Filesystem     1024-blocks     Used Available Capacity Mounted on\n'), null);
  assert.equal(parseDfAvailableKb(''), null);
  assert.equal(parseDfAvailableKb(undefined), null);
});

test('an unparseable df answer names the data root, the exit code and stderr', async () => {
  const getDollar = fakeDollar([
    ['docker info', { code: 0, stdout: '/var/lib/docker\n', stderr: '' }],
    ['df -Pk', { code: 1, stdout: '', stderr: 'df: /var/lib/docker: No such file or directory\n' }],
  ]);
  const { result, lines } = await captureConsole(() => checkDockerDiskSpace(true, { getDollar, containerized: false }));
  assert.equal(result, null);
  assert.deepEqual(lines, [`[VERBOSE] isolation-runner: could not parse df output for Docker disk space (data root '/var/lib/docker', df exit 1, stdout "", stderr "df: /var/lib/docker: No such file or directory")`]);
});

test('a readable df still reports the free space', async () => {
  const getDollar = fakeDollar([
    ['docker info', new Error('Cannot connect to the Docker daemon')],
    ['df -Pk', { code: 0, stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 1000 0 2097152 0% /\n', stderr: '' }],
  ]);
  const { result, lines } = await captureConsole(() => checkDockerDiskSpace(true, { getDollar, containerized: false }));
  assert.deepEqual(result, { availableGiB: 2, dataRoot: '/var/lib/docker' });
  assert.deepEqual(lines, ["[VERBOSE] isolation-runner: Docker data root '/var/lib/docker' has 2.0 GiB free"]);
});

test('socket client measures both daemon stores, never its own mount or a host state snapshot', async () => {
  const commands = [];
  const warnings = [];
  let fail = false;
  const getDollar =
    async () =>
    () =>
    async (strings, ...values) => {
      const command = strings.join(' ') + values.join(' ');
      commands.push(command);
      if (command.startsWith('docker info')) return { code: 0, stdout: '/var/lib/docker' };
      if (fail) return { code: 125, stdout: 'fs\nroot 1 2 100 0% /', stderr: 'mount denied' };
      return { code: 0, stdout: 'fs\nroot 1 2 ' + (command.includes('/var/lib/containerd') ? '1048576' : '2097152') + ' 0% /disk' };
    };
  const opts = { getDollar, socketMounted: true, containerized: true, storageDriver: 'overlayfs', image: 'task:local', logger: { warn: m => warnings.push(m) }, snapshot: () => ({ availableBytes: 999 }) };
  assert.equal((await checkDockerDiskSpace(false, opts)).availableGiB, 1);
  assert.equal(commands.length, 3);
  for (const command of commands.slice(1)) assert.match(command, /^docker run --rm --pull=never --network none .*readonly/);
  const ordinarySocket = await checkDockerDiskSpace(false, { ...opts, socketMounted: false });
  assert.equal(ordinarySocket.source, 'docker-daemon');
  assert.equal(ordinarySocket.availableGiB, 1);
  fail = true;
  assert.equal(await checkDockerDiskSpace(false, opts), null);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(await checkDockerDiskSpace(false, opts), null);
  assert.equal(commands.length, 10, 'An unrelated Docker error must not be retried');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unknown.*mount denied/);
});

test('snapshot and recovery admission measure the daemon without relying on startup options', async () => {
  let free = 12;
  const getDollar =
    async () =>
    () =>
    async (strings, ...args) => {
      if (strings[0].startsWith('docker info')) return { code: 0, stdout: args[0].includes('Driver') ? 'overlayfs' : '/custom/docker' };
      assert.match(strings[0], /^docker run --rm --pull=never/);
      const space = args.includes('-Pi') ? free : args[0].includes('/var/lib/containerd') ? 1048576 : 2097152;
      return { code: 0, stdout: 'fs\nroot 1 2 ' + space + ' 0% /disk' };
    };
  const opts = { containerized: true, requireRoot: true, getDollar };
  const measured = await checkDockerDiskSpace(false, opts);
  assert.equal(measured.availableGiB, 1);
  assert.equal(measured.samples.length, 2);
  free = 0;
  assert.equal((await checkDockerDiskSpace(false, opts)).reason, 'inodes');
});

test('a nested daemon refusing cgroup domain controllers can still bound the read-only df probe', async () => {
  const commands = [];
  const scripts = [];
  const getDollar =
    async () =>
    () =>
    async (strings, ...values) => {
      const command = strings.join(' ') + values.join(' ');
      if (command.startsWith('docker info')) return { code: 0, stdout: '/var/lib/docker' };
      commands.push(command);
      if (command.includes('--memory')) return { code: 125, stderr: 'docker: Error response from daemon: unable to apply cgroup configuration: cannot enter cgroupv2 "/sys/fs/cgroup/docker" with domain controllers -- it is in an invalid state' };
      if (command.includes('--ulimit data=33554432:')) return { code: 125, stderr: 'unable to init seccomp: error adding seccomp filter rule for syscall fstatfs64: cannot allocate memory' };
      scripts.push(values.slice(2));
      return { code: 0, stdout: 'fs\nroot 1 2 1048576 0% /disk' };
    };
  const disk = await checkDockerDiskSpace(false, { containerized: true, storageDriver: 'overlay2', image: 'local', requireRoot: true, getDollar });
  assert.equal(disk?.availableGiB, 1);
  assert.equal(commands.length, 3);
  for (const command of commands.slice(1)) {
    assert.match(command, /--entrypoint sh/);
    assert.match(command, /--security-opt no-new-privileges/);
    assert.match(command, /--pids-limit 16/);
    assert.match(command, /--network none --read-only --cap-drop ALL/);
    assert.doesNotMatch(command, /--cgroup-parent|--privileged/);
  }
  assert.deepEqual(
    scripts.map(([, flag]) => flag),
    ['-Pk', '-Pi']
  );
  for (const [script, flag] of scripts) {
    assert.match(script, /^ulimit -d 32768 && exec df /);
    if (process.platform === 'linux') {
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const { stdout } = await promisify(execFile)('sh', ['-c', script, 'df', flag, '/']);
      assert.ok(parseDfAvailableKb(stdout) > 0);
    }
  }
});
