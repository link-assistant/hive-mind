/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DockerMountBackingError, resolveDockerIsolationMountSources } from '../src/lib/docker/mount-namespace.mjs';
import { planDockerGitConfig } from '../src/lib/docker/isolation/git-config.mjs';
import { buildDockerIsolationStartArgs } from '../src/lib/docker/isolation/index.mjs';
import { getDockerIsolationAuthMounts } from '../src/lib/docker/isolation/mounts.mjs';

const execute = promisify(execFile);
const home = '/home/box';
const gitconfig = `${home}/.gitconfig`;
const gitConfigContents = '[user]\n  name = Hive Test\n  email = fixture@example.invalid\n';

function parentBind(relativePath, hostPath) {
  return { Type: 'bind', Source: `/daemon/state/${hostPath}`, Destination: `${home}/${relativePath}` };
}

test('DooD attests the managed Git directory and copies standalone config files through the CLI', { timeout: 5_000 }, async () => {
  const id = 'a'.repeat(64);
  const gitDirectory = `${home}/.config/git`;
  const managedSource = `${gitDirectory}/config`;
  const directory = { dev: 1n, ino: 1n, isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false };
  const file = { ...directory, ino: 2n, isFile: () => true, isDirectory: () => false };
  const identityFor = source => ([gitconfig, managedSource].includes(source) || source.endsWith('.json') ? file : directory);
  const io = {
    lstat: async source => identityFor(source),
    open: async () => ({
      read: async (buffer, offset) => ({ bytesRead: offset === 0 ? buffer.write(`/containers/${id}/hostname /etc/hostname `) : 0 }),
      close: async () => {},
    }),
  };

  for (const tool of ['codex', 'claude']) {
    const baseMounts = [parentBind('.config/gh', 'gh'), parentBind('.codex', 'codex'), parentBind('.claude', 'claude'), parentBind('.hive-mind', 'hive-mind')];

    async function resolve(parents, env = {}) {
      const exists = async source => ![gitDirectory, managedSource].includes(source) || Boolean(env.GIT_CONFIG_GLOBAL);
      const gitConfig = await planDockerGitConfig({ env, homeDir: home, exists });
      const mounts = await getDockerIsolationAuthMounts({ tool, env, homeDir: home, existsSync: exists, gitConfig });
      const run = async (_binary, args) => {
        if (args[0] === 'inspect') return { stdout: JSON.stringify(parents) };
        if (args[0] !== 'run') return { stdout: args[0] === 'image' ? 'sha256:' + 'c'.repeat(64) : '' };
        if (args.some(arg => arg.startsWith(`type=bind,source=${home}/`))) throw new Error('Docker stderr sentinel');
        const identities = mounts.map(({ source }) => {
          const { ino } = identityFor(source);
          return `1:${ino}:${ino === 2n ? 'file' : 'directory'}`;
        });
        return { stdout: JSON.stringify(identities) };
      };
      const resolved = await resolveDockerIsolationMountSources({ mounts, image: 'synthetic:1', env: { DOCKER_HOST: 'unix:///synthetic.sock' }, io, run });
      return { resolved, gitConfig };
    }

    const standalone = await resolve(baseMounts);
    assert.deepEqual(standalone.gitConfig.copies, [{ source: gitconfig, target: gitconfig }]);
    assert.equal(
      standalone.resolved.some(mount => mount.target === gitconfig),
      false
    );

    const env = { GIT_CONFIG_GLOBAL: managedSource };
    await assert.rejects(resolve(baseMounts, env), error => {
      assert.ok(error instanceof DockerMountBackingError);
      assert.match(error.message, /source "\/home\/box\/\.config\/git"/u);
      assert.match(error.message, /Persist .*bind or volume/u);
      assert.doesNotMatch(error.message, /Docker stderr sentinel/u);
      return true;
    });

    const managed = await resolve([...baseMounts, parentBind('.config/git', 'git')], env);
    assert.deepEqual(
      managed.resolved.find(mount => mount.target === gitDirectory),
      { source: '/daemon/state/git', target: gitDirectory }
    );
    assert.equal(managed.gitConfig.global, managedSource);
    assert.deepEqual(managed.gitConfig.copies, []);
  }
});

test('Git projection honors XDG defaults and leaves a missing explicit override empty', { timeout: 5_000 }, async () => {
  const xdgHome = '/alternate/xdg';
  const xdgConfig = `${xdgHome}/git/config`;
  const exists = source => [xdgConfig, gitconfig].includes(source);
  const defaults = await planDockerGitConfig({ env: { XDG_CONFIG_HOME: xdgHome }, homeDir: home, exists });
  const legacyCopy = { source: gitconfig, target: gitconfig };
  assert.deepEqual(defaults, {
    mount: { source: `${xdgHome}/git`, target: `${home}/.config/git` },
    copies: [legacyCopy],
    global: null,
    fallback: { mount: null, copies: [{ source: xdgConfig, target: `${home}/.config/git/config` }, legacyCopy], global: null },
  });
  const empty = await planDockerGitConfig({ env: { XDG_CONFIG_HOME: xdgHome, GIT_CONFIG_GLOBAL: '/absent/config' }, homeDir: home, exists });
  assert.deepEqual(empty, {
    mount: null,
    copies: [{ source: null, target: `${home}/.config/git/config` }],
    global: `${home}/.config/git/config`,
  });
});

test('only Git config can fall back when a Docker backing check fails', async () => {
  const gitDirectory = `${home}/.config/git`;
  const ghDirectory = `${home}/.config/gh`;
  const launch = async ghAvailable => {
    const calls = [];
    const args = await buildDockerIsolationStartArgs('solve', [], {
      sessionId: 'git-config-fallback',
      tool: 'gemini',
      homeDir: home,
      env: { GIT_CONFIG_GLOBAL: `${gitDirectory}/config` },
      existsSync: source => [`${gitDirectory}/config`, ghDirectory].includes(source),
      resolveMountSources: async ({ mounts }) => {
        const sources = mounts.map(mount => mount.source);
        calls.push(sources);
        if (sources.includes(gitDirectory)) throw new DockerMountBackingError(gitDirectory);
        if (!ghAvailable) throw new DockerMountBackingError(ghDirectory);
        return mounts.map(mount => ({ ...mount, source: '/daemon/gh' }));
      },
    });
    assert.deepEqual(calls, [[ghDirectory, gitDirectory], [ghDirectory]]);
    return args;
  };
  const args = await launch(true);
  assert.ok(args.includes(`/daemon/gh:${ghDirectory}`));
  assert.ok(args.includes(`GIT_CONFIG_GLOBAL=${gitDirectory}/config`));
  assert.ok(!args.includes(`${gitDirectory}:${gitDirectory}`));
  assert.match(args.at(-1), /while \[ ! -e "\$gate" \] && \[ "\$i" -lt 3000 \]; do/u);
  await assert.rejects(launch(false), error => error instanceof DockerMountBackingError && error.message.includes(ghDirectory));
});

test('a managed setup seeds its persistent Git config from the saved DooD identity once', { timeout: 10_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-4157-manager-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const legacy = path.join(state, 'gitconfig');
  const config = path.join(state, 'git', 'config');
  const socket = path.join(root, 'docker.sock');
  const server = net.createServer().listen(socket);
  t.after(() => server.close());
  await once(server, 'listening');
  await fs.mkdir(state);
  await fs.writeFile(legacy, gitConfigContents, { mode: 0o600 });
  await fs.writeFile(
    path.join(root, 'docker'),
    `#!/usr/bin/env bash
set -eu
case "$1 $2" in
  'container inspect')
    case "$4" in
      *'.Mounts'*) sed -n 's|^type=bind,source=\\(.*\\),target=/home/box/[.]hive-mind$|bind true \\1|p' docker-create ;;
      *'.State.Health'*) printf 'healthy\\n' ;;
      *) exit 1 ;;
    esac ;;
  'image inspect') printf 'sha256:fixture\\n' ;;
  'run --pull')
    for argument; do
      case "$argument" in
        type=bind,source=*,target=/mnt)
          stage=\${argument#type=bind,source=}
          stage=\${stage%,target=/mnt}
          [[ -e $stage/git/config ]] || touch "$stage/git/config" ;;
      esac
    done ;;
  'create --pull')
    printf '%s\\n' "$@" > docker-create
    printf 'candidate-id\\n' ;;
  'rename candidate-id'|'start candidate-id') ;;
  *) exit 99 ;;
esac
`,
    { mode: 0o700 }
  );

  const cli = fileURLToPath(new URL('../src/hive-manager/cli.sh', import.meta.url));
  const deploy = () => execute('bash', [cli, 'deploy', '--state-dir', state, '--docker-socket', socket, '--setup', '--no-pull', 'apply'], { cwd: root, env: { ...process.env, PATH: `${root}:${process.env.PATH}`, XDG_RUNTIME_DIR: root } });
  await deploy();
  assert.equal(await fs.readFile(config, 'utf8'), gitConfigContents);
  assert.equal((await fs.stat(config)).mode & 0o777, 0o600);
  const create = (await fs.readFile(path.join(root, 'docker-create'), 'utf8')).split('\n');
  assert.ok(create.includes(`type=bind,source=${socket},target=/var/run/docker.sock`));
  assert.ok(create.includes(`type=bind,source=${state}/git,target=${home}/.config/git`));
  assert.ok(create.includes(`GIT_CONFIG_GLOBAL=${home}/.config/git/config`));

  const updated = gitConfigContents.replace('Hive Test', 'Updated Hive Test');
  await fs.writeFile(config, updated);
  await deploy();
  assert.equal(await fs.readFile(config, 'utf8'), updated);
  assert.equal(await fs.readFile(legacy, 'utf8'), gitConfigContents);
});
