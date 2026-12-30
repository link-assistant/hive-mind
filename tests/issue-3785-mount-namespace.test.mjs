/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mapDockerMountSources, resolveDockerIsolationMountSources } from '../src/lib/docker/mount-namespace.mjs';
import { buildDockerIsolationStartArgs, executeWithIsolation } from '../src/lib/docker/isolation/index.mjs';

const diagnostic = 'Docker mount backing could not be verified. Persist the source in a root-container bind or volume visible to the selected local daemon before launching a task.';
const sourceDiagnostic = source => diagnostic.replace('verified.', `verified for source ${JSON.stringify(source)}.`);
const source = '/operator/.codex/sessions';
const mount = { source, target: '/home/box/.codex/sessions', readOnly: true };
const parent = { Type: 'bind', Source: '/host/state', Destination: '/operator' };
test('root bind and nested volume paths use the most specific daemon source', () => {
  assert.deepEqual(mapDockerMountSources([mount], [parent]), [{ ...mount, source: '/host/state/.codex/sessions' }]);
  assert.deepEqual(mapDockerMountSources([mount], [parent, { Type: 'volume', Source: '/var/lib/docker/volumes/evidence/_data', Destination: source }]), [{ ...mount, source: '/var/lib/docker/volumes/evidence/_data' }]);
  assert.deepEqual(mapDockerMountSources([mount], [{ ...parent, Destination: '/', Source: '/daemon/root' }]), [{ ...mount, source: '/daemon/root/operator/.codex/sessions' }]);
});
for (const [name, mounts, parents, expected = diagnostic] of [
  ['unpersisted layer', [mount], [], sourceDiagnostic(source)],
  ['prefix sibling', [mount], [{ ...parent, Destination: '/oper' }], sourceDiagnostic(source)],
  ['duplicate mapping', [mount], [parent, parent], sourceDiagnostic(source)],
  ['unsupported nested mount', [mount], [parent, { Type: 'tmpfs', Destination: '/operator/.codex' }], sourceDiagnostic(source)],
  ['relative path', [{ ...mount, source: 'operator/auth.json' }], [parent]],
  ['path traversal', [{ ...mount, source: '/operator/../private' }], [parent]],
  ['ambiguous volume argument', [{ ...mount, source: '/operator/private:other' }], [parent]],
  ['ambiguous CSV argument', [{ ...mount, source: '/operator/private,other' }], [parent]],
]) {
  test(`daemon mount mapping rejects ${name}`, () =>
    assert.throws(
      () => mapDockerMountSources(mounts, parents),
      error => error.message === expected
    ));
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-3785-mount-unit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const auth = path.join(root, 'auth.json');
  await fs.writeFile(auth, 'synthetic-protected-state');
  const info = await fs.lstat(auth, { bigint: true });
  return { root, auth, identity: `${info.dev}:${info.ino}:file`, mounts: [{ source: auth, target: '/probe-auth.json' }] };
}

const imageId = 'sha256:' + 'c'.repeat(64);

test('uncertain inspect and a remote context overriding DOCKER_HOST cannot pull or probe', async t => {
  const value = await fixture(t);
  for (const failure of ['context', 'denied', 'partial', 'timeout']) {
    const effects = [];
    const run = async (_, args) => {
      if (args[0] === 'context') return { stdout: '"ssh://remote"' };
      if (args[0] === 'image') {
        if (failure === 'context') return { stdout: imageId };
        if (failure === 'partial') return { stdout: 'sha256:c' };
        throw new Error(failure);
      }
      effects.push(args[0]);
      return { stdout: JSON.stringify([value.identity]) };
    };
    const env = { DOCKER_HOST: 'unix:///local', DOCKER_CONTEXT: failure === 'context' ? 'remote' : '' };
    await assert.rejects(resolveDockerIsolationMountSources({ mounts: value.mounts, image: 'synthetic:image', env, run, pull: () => effects.push('pull') }), { code: 'MOUNT_BACKING' });
    assert.deepEqual(effects, []);
  }
});

test('a same-namespace source requires a bounded read-only backing probe and reaps it', { timeout: 5000 }, async t => {
  const value = await fixture(t);
  const calls = [];
  const run = async (_binary, args) => {
    calls.push(args);
    if (args[0] === 'context') return { stdout: '"unix:///var/run/docker.sock"' };
    if (args[0] === 'run') {
      assert.ok(args.includes('--read-only') && args.includes('none') && args.includes('no-new-privileges'));
      assert.equal(args.includes('--cgroup-parent'), false, 'production inherits the daemon cgroup policy');
      assert.ok(args.includes(`type=bind,source=${value.auth},target=/__hive_mount_probe/0,readonly`));
      return { stdout: JSON.stringify([value.identity]) };
    }
    return { stdout: args[0] === 'image' ? imageId : '' };
  };
  assert.deepEqual(await resolveDockerIsolationMountSources({ mounts: value.mounts, image: 'synthetic:image', env: {}, run }), value.mounts);
  assert.ok(calls.find(args => args[0] === 'run').includes('--rm'));
  assert.ok(calls.find(args => args[0] === 'run').includes(imageId));
  assert.equal(calls.filter(args => args[0] === 'rm').length, 0);
  assert.equal(await fs.readFile(value.auth, 'utf8'), 'synthetic-protected-state');
});

test('an unconfirmed probe cannot remove by name or start another mount probe', async t => {
  const value = await fixture(t);
  for (const output of ['short', 'b'.repeat(64)]) {
    let name;
    const effects = [];
    const run = async (_, args) => {
      if (args[0] === 'image') return { stdout: imageId };
      if (args[0] === 'run') {
        effects.push('run');
        name = args[args.indexOf('--name') + 1];
        assert.ok(args.includes('hive-mind.mount-probe=' + name));
        throw new Error('client timed out');
      }
      if (args[0] === 'ps') {
        assert.ok(args.includes('label=hive-mind.mount-probe=' + name));
        return { stdout: output };
      }
      effects.push(args);
      return { stdout: '' };
    };
    await assert.rejects(resolveDockerIsolationMountSources({ mounts: value.mounts, image: 'synthetic:image', env: { DOCKER_HOST: 'unix:///daemon.sock' }, run }), { cleanupUnconfirmed: true });
    assert.deepEqual(effects, output === 'short' ? ['run'] : ['run', ['rm', '-f', '--', output]]);
  }
});

test('host-socket translation is verified after a wrong same-path identity', { timeout: 5000 }, async t => {
  const value = await fixture(t);
  const id = 'a'.repeat(64);
  const chunks = ['1 0 1:1 / / rw - overlay overlay rw\n', `2 1 1:1 /var/lib/docker/containers/${id}/hostname /etc/hostname rw - ext4 /dev/x rw\n`, ''];
  const io = { ...fs, open: async () => ({ read: async (buffer, offset) => ({ bytesRead: buffer.write(chunks.shift(), offset) }), close: async () => {} }) };
  let probes = 0;
  const run = async (_binary, args) => {
    if (args[0] === 'run') {
      probes++;
      if (probes === 1) return { stdout: '["wrong:private:file"]' };
      assert.ok(args.includes('type=bind,source=/daemon/state/auth.json,target=/__hive_mount_probe/0,readonly'));
      return { stdout: JSON.stringify([value.identity]) };
    }
    if (args[0] === 'inspect') {
      assert.equal(args.at(-1), id);
      return { stdout: JSON.stringify([{ Type: 'bind', Source: '/daemon/state', Destination: value.root }]) };
    }
    return { stdout: args[0] === 'image' ? imageId : '' };
  };
  assert.deepEqual(await resolveDockerIsolationMountSources({ mounts: value.mounts, image: 'synthetic:image', env: { DOCKER_HOST: 'unix:///daemon.sock' }, io, run }), [{ ...value.mounts[0], source: '/daemon/state/auth.json' }]);
  assert.equal(probes, 2);
});

test('a missing image is pulled before probing, using the selected daemon environment', { timeout: 5000 }, async t => {
  const value = await fixture(t);
  const env = { DOCKER_HOST: 'unix:///synthetic-daemon.sock' };
  let installed = false;
  let probes = 0;
  const run = async (_binary, args) => {
    if (args[0] === 'image' && !installed) throw Object.assign(new Error('missing'), { code: 1, stderr: 'Error: No such image: synthetic:image' });
    if (args[0] === 'run') {
      assert.equal(installed, true);
      assert.equal(args[args.indexOf('--pull') + 1], 'never');
      probes++;
      return { stdout: JSON.stringify([value.identity]) };
    }
    return { stdout: args[0] === 'image' ? imageId : '' };
  };
  const pull = async options => {
    assert.deepEqual(options, { image: 'synthetic:image', env });
    installed = true;
  };
  await resolveDockerIsolationMountSources({ mounts: value.mounts, image: 'synthetic:image', env, run, pull });
  assert.equal(probes, 1);
});

for (const variant of ['remote', 'malformed', 'changed', 'symlink']) {
  test(`backing admission rejects ${variant} without exposing Docker diagnostics`, { timeout: 5000 }, async t => {
    const value = await fixture(t);
    let stats = 0;
    const io = {
      ...fs,
      lstat: async (...args) => {
        const info = await fs.lstat(...args);
        if ((variant === 'changed' && stats++ > 0) || variant === 'symlink') return { ...info, ino: info.ino + 1n, isSymbolicLink: () => variant === 'symlink', isFile: () => true, isDirectory: () => false };
        return info;
      },
      open: async () => {
        throw new Error('private-path-sentinel');
      },
    };
    const run = async (_binary, args) => ({ stdout: args[0] === 'run' ? (variant === 'malformed' ? 'private-response-sentinel' : JSON.stringify([value.identity])) : args[0] === 'image' ? imageId : '' });
    const expected = ['changed', 'symlink'].includes(variant) ? sourceDiagnostic(value.auth) : diagnostic;
    await assert.rejects(resolveDockerIsolationMountSources({ mounts: value.mounts, image: 'synthetic:image', env: { DOCKER_HOST: variant === 'remote' ? 'tcp://remote:2376' : 'unix:///daemon.sock' }, run, io }), error => error.message === expected);
  });
}

test('the launcher builder uses attested sources and preserves mount flags', async () => {
  let called = false;
  const args = await buildDockerIsolationStartArgs('solve', [], {
    sessionId: 'synthetic',
    tool: 'codex',
    env: {},
    homeDir: '/operator',
    existsSync: async () => true,
    resolveMountSources: async ({ mounts }) => {
      called = true;
      return mounts.map(entry => ({ ...entry, source: `/daemon${entry.source}` }));
    },
  });
  assert.equal(called, true);
  assert.ok(args.includes('/daemon/operator/.codex/.hive-mind-auth:/home/box/.codex/.hive-mind-auth'));
  assert.equal(
    args.some(arg => arg.startsWith('/operator/')),
    false
  );
});

const commands = [];
for (const credentialState of ['valid', 'dangling', 'inline OpenCode override']) {
  test(`production launch reports preparation failures with ${credentialState} credentials`, { timeout: 5000 }, async t => {
    const dangling = credentialState === 'dangling';
    const inlineOverride = credentialState === 'inline OpenCode override';
    const value = await fixture(t);
    const bin = path.join(value.root, 'bin');
    const callsPath = path.join(value.root, 'calls.jsonl');
    await fs.mkdir(bin);
    await fs.mkdir(path.join(value.root, '.codex'));
    const operatorAuth = path.join(value.root, '.codex/auth.json');
    if (dangling) await fs.symlink('../.hive-mind/codex-auth/auth.json', operatorAuth);
    else await fs.writeFile(operatorAuth, 'synthetic-protected-state');
    await fs.writeFile(path.join(bin, 'docker'), `#!${process.execPath}\nconst fs=require('node:fs');const args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(callsPath)},JSON.stringify(args)+'\\n');if(args[0]==='version')console.log('29.0.0');else if(args[0]==='image')console.log('sha256:'+'c'.repeat(64));else if(args[0]==='ps'||args[0]==='rm')console.log('d'.repeat(64));else if(args[0]==='context')console.log(JSON.stringify('unix:///synthetic.sock'));else{console.error('private-docker-diagnostic-sentinel');process.exitCode=1;}`, { mode: 0o700 });
    const oldUse = globalThis.use;
    const oldPath = process.env.PATH;
    const oldError = console.error;
    const oldWarn = console.warn;
    const before = commands.length;
    const messages = [];
    try {
      process.env.PATH = bin;
      globalThis.use = async () => ({
        $:
          options =>
          async (strings, ...args) => {
            commands.push([String.raw(strings, ...args), options.stdin]);
            if (strings[0] === 'which $') return { code: 0, stdout: '/synthetic/start-command' };
            return { code: 0, stdout: '' };
          },
      });
      console.error = (...args) => messages.push(args.join(' '));
      console.warn = () => {};
      const env = { PATH: bin, HIVE_MIND_DOCKER_ISOLATION_IMAGE: 'synthetic:1', HIVE_MIND_DOCKER_ISOLATION_PULL: 'never' };
      if (inlineOverride) env.OPENCODE_AUTH_CONTENT = 'synthetic-inline-secret';
      const result = await executeWithIsolation('solve', [], { backend: 'docker', homeDir: value.root, tool: inlineOverride ? 'opencode' : 'codex', sessionId: 'synthetic-refused', env });
      assert.equal(result.success, false);
      assert.deepEqual(
        commands.slice(before),
        [
          ['which $', 'ignore'],
          ['docker ps --format {{.Names}}', 'ignore'],
        ],
        'only binary lookup and read-only cleanup verification run, never the task command'
      );
      const stage = inlineOverride ? 'provider-projection' : 'mounts';
      const code = inlineOverride ? 'PROVIDER_CONFIG' : 'MOUNT_BACKING';
      assert.deepEqual(result.preparation, { stage, code, cleanup: 'verified', retryable: false });
      const evidence = `Stage ${stage} (${code}), cleanup verified, retryable false.`;
      assert.ok(result.error.includes(evidence));
      if (inlineOverride) {
        assert.match(result.error, /Task provider preparation failed\. OPENCODE_AUTH_CONTENT can replace shared OpenCode credentials/u);
        assert.ok(messages.some(message => message.includes(result.error)));
        assert.doesNotMatch(messages.join(''), /synthetic-inline-secret/u);
        return;
      }
      const reason = `Task mount preparation failed. ${diagnostic} ${evidence}`;
      if (dangling) {
        assert.ok(result.error.startsWith(reason));
        assert.ok(result.error.includes(`Native credential file ${operatorAuth} is a dangling symlink.`));
        assert.ok(result.error.includes(`Native credential file ${path.join(value.root, '.codex/.hive-mind-auth/auth.json')} is missing.`));
        assert.ok(messages.some(message => message.includes(result.error)));
      } else {
        assert.equal(result.error, reason);
      }
      assert.equal(messages.join('').includes('private-docker-diagnostic-sentinel'), false);
      const calls = (await fs.readFile(callsPath, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      assert.deepEqual(calls[0], ['version', '--format', '{{.Server.Version}}']);
      assert.ok(
        calls.some(args => args[0] === 'run'),
        'the production path performs the backing probe'
      );
      assert.ok(
        calls.some(args => args[0] === 'rm' && args.at(-1) === 'd'.repeat(64)),
        'the failed probe is reaped'
      );
      if (!dangling) assert.equal(await fs.readFile(operatorAuth, 'utf8'), 'synthetic-protected-state');
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      console.error = oldError;
      console.warn = oldWarn;
      if (oldUse === undefined) delete globalThis.use;
      else globalThis.use = oldUse;
    }
  });
}
