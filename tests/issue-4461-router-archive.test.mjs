/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { drainTaskSessionData } from '../src/lib/router/session-drain.mjs';
import { collectRouterLogs } from '../src/lib/router/logs.mjs';
import { ROUTER_DATA_VOLUME_NAME as volume, ROUTER_DATA_MOUNT as mount, ROUTER_SIDECAR_CONTAINER_NAME as router } from '../src/lib/router/isolation.mjs';

const id = 'a'.repeat(64);
const task = 'b'.repeat(64);
const sessionId = 'test-session';
async function fixture(t, handler) {
  const root = await mkdtemp(join(tmpdir(), 'router-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const run = async (binary, args) => {
    calls.push(args);
    if (args[0] === 'inspect') return { stdout: 'false|task|sha256:id|exited' };
    if (args[0] === 'container') {
      const name = args.at(-1);
      return { stdout: JSON.stringify(name === router ? [id, '/' + router, 'sidecar', 'running', [{ Type: 'volume', Name: volume, Destination: mount, RW: true }]] : [task, '/' + sessionId, sessionId, 'exited', []]) };
    }
    return handler(args);
  };
  return { root, calls, options: { tmpDir: root, sessionId, env: {}, run, paths: [{ source: '/home/box/.claude', label: 'claude' }] } };
}

test('a denied copy or an empty acknowledgement is not evidence of an empty task', async t => {
  for (const reply of [{ code: 1, stderr: 'permission denied' }, { stdout: '' }]) {
    const { options } = await fixture(t, () => reply);
    const result = await drainTaskSessionData(options);
    assert.ok(result.error);
    assert.equal(result.skipped, null);
    assert.deepEqual(result.drained, []);
  }
});

test('refuse to overwrite a previous session archive or follow malformed task labels', async t => {
  const { root, calls, options } = await fixture(t, async args => {
    if (args[0] === 'cp') await writeFile(args[2], 'new');
    return { stdout: '' };
  });
  const archive = join(root, 'archive');
  const existing = join(archive, sessionId);
  await mkdir(existing, { recursive: true });
  await writeFile(join(existing, 'claude'), 'old');
  options.env.HIVE_MIND_SESSION_ARCHIVE_DIR = archive;
  assert.ok((await drainTaskSessionData(options)).error);
  assert.equal(await readFile(join(existing, 'claude'), 'utf8'), 'old');
  calls.length = 0;
  assert.ok((await drainTaskSessionData({ ...options, sessionId: '../escape' })).error);
  assert.equal(calls.length, 0);
});

test('an archive needs readback from its actual router container', async t => {
  const { options, calls } = await fixture(t, async args => {
    if (args[0] === 'cp' && !args[2].includes(':')) await writeFile(args[2], 'new');
    return { stdout: '' };
  });
  const result = await drainTaskSessionData(options);
  assert.ok(result.error);
  assert.deepEqual(result.drained, []);
  assert.ok(calls.some(args => args[0] === 'cp' && args[1].startsWith(task + ':')));
  assert.ok(calls.some(args => args[0] === 'cp' && args[2].startsWith(id + ':')));
});

test('a missing router volume must never be implicitly created by an export', async t => {
  const { root, calls, options } = await fixture(t, () => ({ stdout: '' }));
  const result = await collectRouterLogs({
    ...options,
    destination: join(root, 'export'),
    run: async (binary, args) => {
      if (args[0] === 'container' || args[0] === 'inspect') throw Object.assign(new Error('absent'), { code: 1, stderr: 'Error: No such container: ' + router });
      return options.run(binary, args);
    },
  });
  assert.equal(result.collected, false);
  assert.ok(!calls.some(args => args[0] === 'run'));
});

test('a swapped task name or a shadow mount prevents copying archive data', async t => {
  const { options, calls } = await fixture(t, () => ({ stdout: '' }));
  const run = async (binary, args) => {
    const reply = await options.run(binary, args);
    if (args[0] !== 'container') return reply;
    const fields = JSON.parse(reply.stdout);
    if (args.at(-1) === router) fields[4].push({ Destination: mount + '/audit.jsonl', Type: 'bind' });
    else fields[2] = 'another-session';
    return { stdout: JSON.stringify(fields) };
  };
  assert.ok((await drainTaskSessionData({ ...options, run })).error);
  assert.equal((await collectRouterLogs({ ...options, run, destination: join(options.tmpDir, 'out') })).collected, false);
  assert.ok(calls.every(args => args[0] === 'container'));
});

test('a failed staging cleanup leaves the verified host receipt and a warning', async t => {
  const { root, options } = await fixture(t, async args => {
    if (args[0] === 'cp') await writeFile(args[2], 'new');
    return { stdout: '' };
  });
  const io = await import('node:fs/promises');
  const fsImpl = {
    promises: {
      ...io,
      rm: async () => {
        throw new Error('busy');
      },
    },
  };
  const result = await drainTaskSessionData({ ...options, fsImpl, env: { HIVE_MIND_SESSION_ARCHIVE_DIR: join(root, 'archive') } });
  assert.match(result.error, /cleanup/);
  assert.deepEqual(result.drained, ['claude']);
  assert.equal(JSON.parse(await readFile(join(result.destination, 'manifest.json'), 'utf8')).containerId, task);
});
