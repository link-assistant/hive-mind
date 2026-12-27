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
  const { result, lines } = await captureConsole(() => checkDockerDiskSpace(true, { getDollar }));
  assert.equal(result, null);
  assert.deepEqual(lines, [`[VERBOSE] isolation-runner: could not parse df output for Docker disk space (data root '/var/lib/docker', df exit 1, stdout "", stderr "df: /var/lib/docker: No such file or directory")`]);
});

test('a readable df still reports the free space', async () => {
  const getDollar = fakeDollar([
    ['docker info', new Error('Cannot connect to the Docker daemon')],
    ['df -Pk', { code: 0, stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 1000 0 2097152 0% /\n', stderr: '' }],
  ]);
  const { result, lines } = await captureConsole(() => checkDockerDiskSpace(true, { getDollar }));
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
      if (fail) return { code: 1, stdout: 'fs\nroot 1 2 100 0% /', stderr: 'mount denied' };
      return { code: 0, stdout: 'fs\nroot 1 2 ' + (command.includes('/var/lib/containerd') ? '1048576' : '2097152') + ' 0% /disk' };
    };
  const opts = { getDollar, socketMounted: true, containerized: true, storageDriver: 'overlayfs', image: 'task:local', logger: { warn: m => warnings.push(m) }, snapshot: () => ({ availableBytes: 999 }) };
  assert.equal((await checkDockerDiskSpace(false, opts)).availableGiB, 1);
  assert.equal(commands.length, 3);
  for (const command of commands.slice(1)) assert.match(command, /^docker run --rm --pull=never --network none .*readonly/);
  fail = true;
  assert.equal(await checkDockerDiskSpace(false, opts), null);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(await checkDockerDiskSpace(false, opts), null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unknown.*mount denied/);
});
