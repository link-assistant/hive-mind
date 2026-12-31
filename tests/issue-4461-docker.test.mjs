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

test('a matching string in the wrong role cannot prove a resume', async () => {
  const valid = { backend: 'docker', identifier: 'exec', uuid: 'exec', sessionName: 'worker-resume-1', previousSessionName: 'worker', snapshotImage: 'start-command-resume/worker:1', mode: 'docker-snapshot' };
  for (const change of [{ identifier: 'other' }, { uuid: 'other', previousSessionName: 'exec', sessionName: 'exec-resume-1', snapshotImage: 'start-command-resume/exec:1' }, { sessionName: 'worker-resume-2' }, { snapshotImage: null }, { mode: 'docker-start' }, null]) {
    reply = { code: 0, stdout: JSON.stringify({ ...valid, ...change }) };
    const result = await resumeIsolatedSession('exec', { executionUuid: 'exec', containerName: 'worker' });
    assert.equal(result.success, !change);
    if (change) assert.equal(result.uncertain, true);
  }
  reply = { code: 1, stderr: 'docker: invalid option --network' };
  assert.equal((await resumeIsolatedSession('exec')).uncertain, true);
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

import { EventEmitter } from 'node:events';
import { watchRouterTaskContainer } from '../src/lib/router/task-isolation.mjs';
import { inspectDockerContainer, reconcileSidecarLeases, readSidecarState } from '../src/lib/docker/sidecar.mjs';
import { inspectDockerContainerState as inspectStatus } from '../src/lib/sessions/monitor/status-query.mjs';
import { inspectDockerContainerState as inspectControl, killDockerContainer } from '../src/lib/docker/container-control.mjs';

test('container absence needs a single matching Docker diagnostic from both inspection APIs', async t => {
  const dir = await fixture(t);
  const originalPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = originalPath;
  });
  process.env.PATH = dir;
  const absent = 'Error response from daemon: No such container: worker';
  for (const [stderr, code, stdout, removed] of [
    ['access denied: No such object: worker', 1, '', false],
    ['Error: No such object: different', 1, '', false],
    [absent, 137, '', false],
    [absent, 1, 'partial', false],
    [absent, 1, '', true],
    ['Error: No such object: worker', 1, '', true],
  ]) {
    reply = { stderr, code, stdout };
    await writeFile(join(dir, 'docker'), "#!/bin/sh\necho '" + stdout + "'\necho '" + stderr + "' >&2\nexit " + code + '\n', { mode: 0o700 });
    assert.equal(await inspectControl('worker'), removed ? 'removed' : null, stderr);
    assert.deepEqual(await inspectStatus('worker'), removed ? { exists: false } : null, stderr);
  }
  for (const [stdout, state] of [
    ['exited', null],
    ['exited true', null],
    ['running false stale', null],
    ['paused true', 'paused'],
    ['running false', 'running'],
  ]) {
    await writeFile(join(dir, 'docker'), "#!/bin/sh\necho '" + stdout + "'\n");
    assert.equal(await inspectControl('worker'), state);
  }
});

test('a Docker kill receipt must belong to the intended target', async () => {
  for (const change of [{ signal: 'SIGTERM' }, { stdout: '' }, { stdout: 'other' }, null]) {
    reply = { code: 0, stdout: 'worker\n', ...change };
    assert.equal((await killDockerContainer('worker')).success, !change);
  }
});

test('uncertain Docker waits retain live task tokens and unconfirmed revocation is visible', async () => {
  for (const [code, stdout, stderr, calls, revoked] of [
    [1, '', 'permission denied', 0, false],
    [null, '', '', 0, false],
    [1, '', 'Error: No such object: different', 0, false],
    [0, '', '', 0, false],
    [0, '1\n0', '', 0, false],
    [0, '137', '', 1, false],
    [0, '0', '', 1, true],
    [1, '', 'Error response from daemon: No such container: worker', 1, true],
  ]) {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), unref() {} });
    let attempts = 0;
    const watch = watchRouterTaskContainer({
      router: { tokenId: 'id' },
      sessionId: 'worker',
      spawn: () => child,
      release: async () => {
        attempts++;
        return { revoked };
      },
    });
    child.stdout.emit('data', stdout);
    child.stderr.emit('data', stderr);
    child.emit('close', code);
    assert.equal((await watch.done).released, revoked);
    assert.equal(attempts, calls);
  }
});

test('maintenance cannot drop leases on an inspection error or partial liveness reply', async () => {
  const leases = [{ sessionId: 'worker', containerSeen: true }];
  for (const result of [{ stderr: 'denied' }, { stderr: 'Error: No such object: different' }, { stdout: 'false' }, { stdout: 'false|img|digest|unknown' }, { code: 1, stdout: 'false|img|digest|exited' }]) {
    let dropped = 0;
    const run = async () => {
      if (result.stderr) throw Object.assign(new Error('private'), result);
      return result;
    };
    await assert.rejects(reconcileSidecarLeases(leases, { run, onDropped: () => dropped++ }), /inspect/i);
    assert.equal(dropped, 0);
  }
});

test('missing lease state can initialize, damaged or unreadable state blocks replacement', async () => {
  const read = contents =>
    readSidecarState({
      fileName: 'sidecar.json',
      emptyState: { version: 1, leases: [] },
      fsImpl: {
        promises: {
          readFile: async () => {
            if (typeof contents === 'string') return contents;
            throw contents;
          },
        },
      },
    });
  assert.deepEqual(await read({ code: 'ENOENT' }), { version: 1, leases: [] });
  for (const value of [{ code: 'EIO' }, '{"secret":"private"', '{}', '{"leases":[null]}', '{"version":2,"leases":[]}', '{"leases":[{"sessionId":"task"},{"sessionId":"task"}]}']) {
    await assert.rejects(read(value), error => !error.message.includes('private'));
  }
});

import { ensureInternalDockerNetwork, ensureDockerVolume, attachDockerNetwork, writeSidecarState } from '../src/lib/docker/sidecar.mjs';
import { attachRouterTaskContainer, registerFormalAiWithRouter } from '../src/lib/router/task-isolation.mjs';
import { acquireFormalAiSidecarForTask, attachFormalAiTaskContainer } from '../src/lib/formal-ai/isolation.mjs';

test('internal sidecar network must be verifiable and unused before replacement', async () => {
  for (const stdout of ['false|1', 'false|', 'true|oops', 'false|0|extra', 'malformed', null]) {
    let mutations = 0;
    await assert.rejects(
      ensureInternalDockerNetwork({
        name: 'private',
        run: async (_, args) => {
          if (args[1] !== 'inspect') mutations++;
          if (stdout === null) throw new Error('daemon unavailable');
          return { stdout };
        },
      })
    );
    assert.equal(mutations, 0);
  }
  let calls = 0;
  await assert.rejects(ensureInternalDockerNetwork({ name: 'private', run: async () => ({ stdout: ++calls === 1 ? 'false|0' : calls === 2 ? 'private' : calls === 3 ? 'network-id' : 'false|0' }) }));
  assert.equal(calls, 4);
});

test('sidecar volume creation needs verified absence and a matching receipt', async () => {
  for (const stderr of ['permission denied', 'Error: No such volume: other', 'Error: No such volume: data']) {
    let created = 0;
    await assert.rejects(
      ensureDockerVolume({
        name: 'data',
        run: async (_, args) => {
          if (args[1] === 'inspect') throw Object.assign(new Error('missing'), { code: 1, stderr });
          created++;
          return { stdout: 'other' };
        },
      })
    );
    assert.equal(created, stderr.endsWith(': data') ? 1 : 0);
  }
});

test('sidecar adapters reject contradictory grants, attachments, wiring and registration', async () => {
  const run = async () => {
    throw new Error('endpoint with name other already exists in network bridge');
  };
  assert.equal((await attachDockerNetwork({ network: 'bridge', container: 'worker', run })).attached, false);
  const options = { sidecar: {}, router: {}, attach: async () => ({ attached: true, error: 'denied' }), wire: async () => ({ wired: true }), register: async () => ({ registered: true }) };
  assert.ok(await attachFormalAiTaskContainer(options));
  assert.ok(await attachRouterTaskContainer(options));
  assert.ok(await registerFormalAiWithRouter(options));
  const attach = async () => ({ attached: true });
  assert.ok(await attachRouterTaskContainer({ ...options, attach, wire: async () => ({ wired: true, ok: false }) }));
  assert.ok(await registerFormalAiWithRouter({ ...options, attach, register: async () => ({ registered: true, success: false }) }));
  const result = await acquireFormalAiSidecarForTask({ backend: 'docker', model: 'formal-ai', env: {}, acquire: async () => ({ baseUrl: 'http://router', success: false }) });
  assert.equal(result.sidecar, null);
  assert.ok(result.error);
});

test('metadata-only sidecar writes preserve current leases and the private file mode', async t => {
  const options = { env: { HIVE_MIND_STATE_DIR: await fixture(t) }, fileName: 'leases.json', emptyState: { version: 1, leases: [] } };
  const leases = [{ sessionId: 'worker' }];
  await writeSidecarState({ leases }, options);
  await writeSidecarState({ image: 'updated' }, options);
  assert.deepEqual((await readSidecarState(options)).leases, leases);
  const { stat } = await import('node:fs/promises');
  assert.equal((await stat(join(options.env.HIVE_MIND_STATE_DIR, options.fileName))).mode & 0o777, 0o600);
});

import { startSidecarMaintenance, readDockerImageDigest } from '../src/lib/docker/sidecar.mjs';

test('unavailable image inventory cannot authorize pulling over a local image', async () => {
  const read = result => readDockerImageDigest('worker', { run: async () => result });
  for (const result of [{ code: 1, stderr: 'access denied' }, { stdout: 'partial' }, { stdout: '' }]) await assert.rejects(read(result));
  assert.equal(await read({ code: 1, stderr: 'Error: No such image: worker' }), null);
  assert.equal(await read({ stdout: 'sha256:abc' }), 'sha256:abc');
});

test('maintenance ticks cannot overlap and a synchronous adapter failure does not kill the timer', async () => {
  let tick,
    complete,
    calls = 0;
  const timer = startSidecarMaintenance({
    runTick: () => {
      calls++;
      if (calls === 1) throw new Error('failed');
      return new Promise(resolve => {
        complete = resolve;
      });
    },
    setIntervalImpl: callback => {
      tick = callback;
      return {};
    },
    clearIntervalImpl: () => {},
  });
  await new Promise(resolve => setImmediate(resolve));
  tick();
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  timer.stop();
  complete();
  await new Promise(resolve => setImmediate(resolve));
  tick();
  assert.equal(calls, 2);
});

import { symlink } from 'node:fs/promises';
import { pathExists, planDockerGitConfig } from '../src/lib/docker/isolation/git-config.mjs';
import { ensureHostGitIdentityForIsolation } from '../src/lib/docker/isolation/git-identity.mjs';
import { prepareDockerIsolationHostPaths } from '../src/lib/docker/isolation/mounts.mjs';

test('a broken or inaccessible Git configuration is never authorization to repair', async t => {
  const homeDir = await fixture(t);
  const legacy = join(homeDir, '.gitconfig');
  assert.equal(await pathExists(legacy), false);
  await symlink(legacy, legacy);
  let repairs = 0;
  const options = {
    homeDir,
    env: {},
    repair: async () => {
      repairs++;
      return { success: true };
    },
    logger: { warn() {} },
  };
  const result = await ensureHostGitIdentityForIsolation(options);
  assert.equal(repairs, 0);
  assert.equal(result.repaired, false);
  assert.match(result.warnings.join(), /ELOOP/);
  assert.ok(!result.warnings.join().includes(homeDir));
  await assert.rejects(planDockerGitConfig(options), { code: 'ELOOP' });
  await assert.rejects(pathExists('/dev/null/file'), { code: 'ENOTDIR' });
  for (const GIT_CONFIG_GLOBAL of ['', join(homeDir, 'absent')]) {
    const outcome = await ensureHostGitIdentityForIsolation({ ...options, env: { GIT_CONFIG_GLOBAL } });
    assert.equal(outcome.repaired, false);
    assert.equal(repairs, 0);
  }
});

test('identity repair needs a positive write and a second readable probe', async () => {
  for (const receipt of [{ success: true, error: 'private' }, { success: 'false' }, { success: true }]) {
    let configured = false;
    const result = await ensureHostGitIdentityForIsolation({
      env: {},
      logger: { warn() {} },
      existsSync: async () => {
        if (!configured) return false;
        if (receipt.error || receipt.success !== true) return true;
        throw Object.assign(new Error('private'), { code: 'EIO' });
      },
      repair: async () => {
        configured = true;
        return receipt;
      },
    });
    assert.equal(result.repaired, false);
    assert.equal(result.warnings.length, 1);
    assert.doesNotMatch(result.warnings[0], /private/);
  }
});

test('a credential probe error during Docker setup cannot become a missing file', async t => {
  const homeDir = await fixture(t);
  const io = await import('node:fs/promises');
  const fsImpl = {
    promises: {
      ...io,
      access: async p => {
        if (p.endsWith('.credentials.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return io.access(p);
      },
    },
  };
  await assert.rejects(prepareDockerIsolationHostPaths({ tool: 'claude', homeDir, env: {}, fsImpl }), { code: 'EACCES' });
});

test('do not follow a dangling Git symlink into a missing repair destination', async t => {
  const homeDir = await fixture(t);
  const target = join(homeDir, 'missing');
  await symlink(target, join(homeDir, '.gitconfig'));
  let attempted = false;
  const result = await ensureHostGitIdentityForIsolation({
    homeDir,
    env: {},
    logger: { warn() {} },
    repair: async () => {
      attempted = true;
    },
  });
  assert.equal(attempted, false);
  assert.match(result.warnings[0], /ENOLINK/);
  assert.equal(await pathExists(target), false);
});

import * as quota from '../src/lib/docker/container-resource-monitor.mjs';

test('disk enforcement uses the measured immutable ID and rejects ambiguous kill receipts', async () => {
  const id = 'a'.repeat(64);
  for (const receipt of [{ success: 'false' }, { success: true, error: 'denied' }, { success: true, ok: false }, { success: true }]) {
    const session = { containerName: 'worker', observedContainerId: id, containerResourceLimits: { diskBytes: 5 } };
    let killed;
    const result = await quota.enforceContainerDiskLimitForSession('root', session, 6, {
      killContainer: async target => {
        killed = target;
        return receipt;
      },
    });
    assert.equal(killed, id);
    assert.equal(result.stopped, receipt.success === true && !receipt.error && receipt.ok !== false);
  }
});

test('disk enforcement survives failed state writes and does not attribute a previous kill to a replacement', async () => {
  const id = 'b'.repeat(64);
  const session = { containerName: 'worker', observedContainerId: id, containerResourceLimits: { diskBytes: 5 } };
  let writes = 0;
  const persistSnapshot = () => {
    writes++;
    if (writes === 1) throw new Error('private');
    return Promise.reject(new Error('private'));
  };
  const result = await quota.enforceContainerDiskLimitForSession('root', session, 6, { persistSnapshot, killContainer: async () => ({ success: true }) });
  assert.equal(result.stopped, true);
  assert.equal(writes, 2);
  assert.equal(result.persisted, false);
  delete session.containerResourceLimitExceeded;
  await quota.enforceContainerDiskLimitForSession('root', session, 6, {
    killContainer: async () => {
      session.observedContainerId = 'c'.repeat(64);
      delete session.containerResourceLimitExceeded;
      return { success: true };
    },
  });
  assert.equal(session.containerResourceLimitExceeded, undefined);
});

test('quota measurements require the expected execution, name and a complete size on one container', async () => {
  const id = 'd'.repeat(64);
  for (const change of [{ id: 'short' }, { name: '/another' }, { uuid: 'stale' }, { bytes: -1 }, { bytes: '100' }, { state: 'exited' }, null]) {
    const data = { id, name: '/worker', uuid: 'exec', bytes: 100, state: 'running', ...change };
    reply = { code: 0, stdout: JSON.stringify(Object.values(data)) };
    const result = await quota.measureQuotaLayer({ containerName: 'worker', executionUuid: 'exec' });
    assert.deepEqual(result, change ? null : { id, bytes: 100 });
    assert.equal(await quota.measureQuotaLayer({ containerName: 'worker', executionUuid: 'exec', observedContainerId: 'f'.repeat(64) }), null);
  }
});

test('filesystem samples stay with the execution that requested them', async () => {
  const { refreshDockerContainerFilesystemSizeForSession: refresh } = await import('../src/lib/sessions/monitor/filesystem.mjs');
  for (const change of ['executionUuid', 'dockerContainerName', 'observedContainerId', 'entry', null]) {
    const session = { isolationBackend: 'docker', executionUuid: 'exec', dockerContainerName: 'worker' };
    const activeSessions = new Map([['task', session]]);
    const saved = [];
    const bytes = await refresh('task', session, {
      activeSessions,
      persistSessionSnapshot: (name, info) => saved.push([name, info.containerFilesystemLastBytes]),
      sizeProvider: async () => {
        if (change === 'entry') activeSessions.set('task', { ...session });
        else if (change) session[change] = 'new';
        return 10;
      },
    });
    assert.equal(bytes, change ? null : 10);
    assert.deepEqual(saved, change ? [] : [['task', 10]]);
    assert.equal(session.containerFilesystemLastBytes, change ? undefined : 10);
  }
});

test('Docker daemon volume get errors only confirm absence of the exact inspected volume', async () => {
  const name = 'hive-mind-router-data';
  const stderr = 'Error response from daemon: get ' + name + ': no such volume\n';
  for (const extra of [{ stderr: stderr.replace(name, 'other') }, { stderr: stderr + 'permission denied' }, { stdout: 'partial' }, { signal: 'SIGKILL' }, { code: 125 }, {}]) {
    let creates = 0;
    const pending = ensureDockerVolume({
      name,
      run: async (_, args) => {
        if (args[1] === 'inspect') throw Object.assign(new Error('Command failed'), { code: 1, stderr, ...extra });
        creates++;
        return { stdout: name };
      },
    });
    if (Object.keys(extra).length) await assert.rejects(pending);
    else assert.deepEqual(await pending, { created: true });
    assert.equal(creates, Object.keys(extra).length ? 0 : 1);
  }
});

test('the same-named Router network exists before the first sidecar container', async () => {
  const name = 'hive-mind-router';
  const run = async (_, args) => {
    if (!args.includes('--type=container')) throw Object.assign(new Error('network matched'), { code: 1, stderr: 'template parsing error: no State field on network' });
    throw Object.assign(new Error('missing'), { code: 1, stderr: 'Error: No such container: ' + name });
  };
  assert.equal((await inspectDockerContainer(name, { run })).exists, false);
  for (const problem of [
    { code: 1, stderr: 'permission denied' },
    { code: 1, stderr: 'No such network: ' + name },
    { code: 1, stderr: 'No such container: ' + name, killed: true },
  ]) {
    await assert.rejects(inspectDockerContainer(name, { run: async () => problem }), /inspect/);
  }
});

test('Docker launcher probe retries a lost read before launch and never replays a task', async () => {
  const { checkDockerLauncher } = await import('../src/lib/docker/daemon-preflight.mjs');
  const calls = [],
    warnings = [];
  const execute = async (name, args) => {
    calls.push([name, ...args]);
    if (calls.length === 1) throw Object.assign(new Error('private'), { killed: true, signal: 'SIGKILL' });
    return { stdout: 'Server:\n Server Version: 29.0.1\n' };
  };
  assert.equal(await checkDockerLauncher({}, { execute, delay: async () => {}, warn: text => warnings.push(text) }), null);
  assert.deepEqual(calls, [
    ['docker', 'info'],
    ['docker', 'info'],
  ]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /timed out/);
  assert.doesNotMatch(warnings[0], /private/);
});
test('Docker launcher probe separates denial, malformed success, cancellation and persistent timeout', async () => {
  const { checkDockerLauncher } = await import('../src/lib/docker/daemon-preflight.mjs');
  for (const [error, expected, count] of [
    [{ stderr: 'permission denied unix:///private' }, /Permission denied/, 1],
    [null, /server version/i, 1],
    [{ killed: true, signal: 'SIGKILL' }, /timed out/, 2],
    [{ stderr: 'cannot connect to the Docker daemon' }, /Cannot connect/, 2],
    [{ stderr: 'private' }, /preflight failed/, 1],
  ]) {
    let calls = 0;
    const diagnostic = await checkDockerLauncher(
      {},
      {
        execute: async () => {
          calls++;
          if (error) throw error;
          return { stdout: 'Client: 29.0.1' };
        },
        delay: async () => {},
        warn: () => {},
      }
    );
    assert.match(diagnostic, expected);
    assert.doesNotMatch(diagnostic, /private/);
    assert.equal(calls, count);
  }
  const signal = AbortSignal.abort();
  await assert.rejects(checkDockerLauncher({}, { signal, execute: async () => assert.fail() }), { name: 'AbortError' });
});

test('launcher denial is diagnosed without claiming a daemon outage or successful execution', async t => {
  const { diagnoseLauncherProbe } = await import('../src/lib/docker/daemon-preflight.mjs');
  const dir = await fixture(t);
  const result = { error: 'Docker is installed but not running.' };
  const env = { PATH: dir };
  assert.equal(await diagnoseLauncherProbe({ error: 'unrelated' }, env), null);
  await writeFile(join(dir, 'docker'), '#!/bin/sh\necho "permission denied at private" >&2\nexit 1\n', { mode: 0o700 });
  assert.match(await diagnoseLauncherProbe(result, env), /Permission denied/);
  await writeFile(join(dir, 'docker'), '#!/bin/sh\necho " Server Version: 29.1.0"\n');
  assert.match(await diagnoseLauncherProbe(result, env), /now responds.*Inspect the execution/);
});
