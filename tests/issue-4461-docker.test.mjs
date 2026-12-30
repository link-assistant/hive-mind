/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyFromDockerContainer } from '../src/lib/docker/isolation/docker-cp.mjs';
import { getStartCommandVersion, resetStartCommandVersionCacheForTests, findStartCommandBinary } from '../src/lib/cli/start-command-cli.mjs';
import { resumeIsolatedSession, resumeAllIsolationSessions } from '../src/lib/docker/isolation/resume.mjs';
import { pauseDockerSession, unpauseDockerSession } from '../src/lib/docker/container-control.mjs';
import { checkDockerDaemonReachability } from '../src/lib/docker/daemon-preflight.mjs';

let binary = '/bin/echo';
let reply;
let lookup = 0;
const original = globalThis.use;
globalThis.use = async name => {
  assert.equal(name, 'command-stream');
  return { $: () => async strings => (strings[0].startsWith('which') ? { code: lookup, stdout: binary } : reply) };
};
test.after(() => {
  globalThis.use = original;
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'launcher test '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('failed binary lookup cannot authorize a launcher from partial output', async () => {
  lookup = 1;
  const found = await findStartCommandBinary();
  lookup = 0;
  assert.equal(found, null);
});
test('a failed docker cp may have left a partial rollout', async () => {
  for (const code of [1, 137, null, 0]) {
    reply = { code, signal: code === 0 ? 'SIGKILL' : null, stdout: 'partial', stderr: 'read interrupted' };
    const result = await copyFromDockerContainer('old', '/state', '/temporary');
    assert.equal(result.success, false);
    assert.match(result.error, /read interrupted/);
  }
  reply = { code: 0, stdout: '' };
  assert.equal((await copyFromDockerContainer('old', '/state', '/temporary')).success, true);
});

test('start-command capabilities belong to the successful binary that reported them', async t => {
  const dir = await fixture(t);
  resetStartCommandVersionCacheForTests();
  const first = join(dir, 'first'),
    second = join(dir, 'second');
  await writeFile(first, "#!/bin/sh\necho 'start-command version: 1.1.2'\n", { mode: 0o700 });
  await writeFile(second, "#!/bin/sh\necho 'start-command version: 0.33.0'\nexit 1\n", { mode: 0o700 });
  assert.equal(await getStartCommandVersion({ binary: first }), '1.1.2');
  assert.equal(await getStartCommandVersion({ binary: second }), null);
  await writeFile(second, "#!/bin/sh\necho 'start-command version: 0.33.0'\n");
  assert.equal(await getStartCommandVersion({ binary: second }), '0.33.0');
});

test('empty Docker server evidence fails even when the CLI exits zero', async t => {
  const dir = await fixture(t);
  await writeFile(join(dir, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  assert.match(await checkDockerDaemonReachability({ PATH: dir }), /version/i);
});

test('pause and unpause require a matching execution, verb and Docker state', async t => {
  binary = join(await fixture(t), '$');
  t.after(() => {
    binary = '/bin/echo';
  });
  for (const action of ['pause', 'unpause']) {
    const paused = action === 'pause';
    const run = paused ? pauseDockerSession : unpauseDockerSession;
    const valid = { action, identifier: 'exec', uuid: 'exec', backend: 'docker', sessionName: 'worker', status: paused ? 'paused' : 'unpaused', dockerState: paused ? 'paused' : 'running', paused };
    for (const change of [{ success: false }, { error: 'denied' }, { action: 'other' }, { uuid: 'other' }, { identifier: 'other' }, { paused: !paused }, { dockerState: 'exited' }, { status: 'failed' }, null]) {
      await writeFile(binary, "#!/bin/sh\necho '" + JSON.stringify({ ...valid, ...change }) + "'\n", { mode: 0o700 });
      assert.equal((await run('exec')).success, !change);
    }
  }
});

test('resume with no matching receipt leaves the launch outcome unknown', async () => {
  const valid = { backend: 'docker', uuid: 'exec', sessionName: 'worker', mode: 'docker-start' };
  for (const change of [{ success: false }, { error: 'denied' }, { mode: 'other' }, { uuid: 'other' }, { sessionName: null }, null]) {
    reply = { code: 0, stdout: JSON.stringify({ ...valid, ...change }) };
    const result = await resumeIsolatedSession('exec');
    assert.equal(result.success, !change);
    if (change) assert.equal(result.uncertain, true);
  }
});

test('resume-all distinguishes an empty inventory from partial or duplicate records', async () => {
  const record = { uuid: 'exec', backend: 'docker', sessionName: 'worker', action: 'running', state: 'running' };
  for (const stdout of ['', 'not json', JSON.stringify({ count: 1, executions: [] }), JSON.stringify({ error: 'denied', executions: [] }), JSON.stringify([null]), JSON.stringify([record, record]), JSON.stringify([{ ...record, exitCode: '' }])]) {
    reply = { code: 0, stdout };
    assert.equal((await resumeAllIsolationSessions()).success, false);
  }
  reply = { code: 0, stdout: '{"count":0,"executions":[]}' };
  assert.equal((await resumeAllIsolationSessions()).success, true);
});
