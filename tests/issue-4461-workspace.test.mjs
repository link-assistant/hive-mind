/** @hive-mind-test-suite default,pr-essential */
import { parse } from 'yaml';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const run = promisify(execFile);
async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'workspace test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (name, body) => {
    const path = join(root, name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, body, { mode: 0o700 });
  };
  for (const file of ['gitpod-backup-auth.sh', 'gitpod-restore-auth.sh', 'docker-restore-auth.sh']) {
    await put(file, (await readFile(file, 'utf8')).replaceAll('/workspace', '$HOME').replaceAll('/home/box', '$HOME'));
  }
  await symlink(resolve('scripts'), join(root, 'scripts'));
  // github-retry-ok: writes a local stub executable with a deterministic exit code
  await put('gh', '#!/bin/bash\nexit "${GH_STATUS:-0}"');
  await put('claude-profiles', '#!/bin/bash\necho "$*" >> "$HOME/profiles"\nexit "${PROFILE_STATUS:-0}"');
  const invoke = (script, env = {}, args = []) => run('bash', [resolve(root, script), ...args], { cwd: root, env: { HOME: root, PATH: root + ':/usr/bin:/bin', ...env } });
  return { root, put, invoke };
}

test('Gitpod restore refuses a missing backup even when stale credentials remain', async t => {
  const { root, put, invoke } = await workspace(t);
  await put('.config/gh/hosts.yml', 'stale-canary');
  await assert.rejects(invoke('gitpod-restore-auth.sh'), error => error.code !== 0 && !error.stdout.includes('✅'));
  await assert.rejects(stat(join(root, 'profiles')), { code: 'ENOENT' });
});
test('Gitpod backup verifies private files, detects silent cp failure and checks login', async t => {
  const { root, put, invoke } = await workspace(t);
  await put('.config/gh/hosts.yml', 'new-canary');
  await put('.persisted-configs/gh/hosts.yml', 'previous');
  await put('cp', '#!/bin/bash\nexit 0');
  await assert.rejects(invoke('gitpod-backup-auth.sh'));
  const backup = join(root, '.persisted-configs/gh/hosts.yml');
  assert.equal(await readFile(backup, 'utf8'), 'previous');
  await rm(join(root, 'cp'));
  await assert.rejects(invoke('gitpod-backup-auth.sh', { GH_STATUS: '2' }));
  await invoke('gitpod-backup-auth.sh');
  assert.equal(await readFile(backup, 'utf8'), 'new-canary');
  assert.equal((await stat(backup)).mode & 0o077, 0);
  await rm(join(root, '.config/gh'), { recursive: true });
  await invoke('gitpod-restore-auth.sh');
  assert.equal(await readFile(join(root, '.config/gh/hosts.yml'), 'utf8'), 'new-canary');
  assert.match(await readFile(join(root, 'profiles'), 'utf8'), /--watch gitpod/);
});
test('Docker restore supports absent optional mounts but propagates errors on supplied mounts', async t => {
  const { root, put, invoke } = await workspace(t);
  await invoke('docker-restore-auth.sh');
  await put('.persisted-configs/claude-code/config', 'dummy');
  await put('.persisted-configs/gh/hosts.yml', 'dummy');
  await put('.persisted-configs/claude/profile', 'dummy');
  await assert.rejects(invoke('docker-restore-auth.sh', { GH_STATUS: '1' }));
  await assert.rejects(invoke('docker-restore-auth.sh', { PROFILE_STATUS: '2' }));
  await invoke('docker-restore-auth.sh');
  assert.equal(await readFile(join(root, '.config/claude-code/config'), 'utf8'), 'dummy');
  await symlink(join(root, 'profiles'), join(root, '.persisted-configs/gh/unsafe'));
  await assert.rejects(invoke('docker-restore-auth.sh'));
});
test('Docker solve passes literal argv to installed solve only after verified restoration', async t => {
  const { root, put, invoke } = await workspace(t);
  await put(
    'docker',
    `#!/bin/bash
case $1 in
info) exit 0 ;;
images) echo image; exit "\${LIST_STATUS:-0}" ;;
run)
  while [[ "$1" != hive-mind-solver && $# -gt 0 ]]; do
    if [[ $1 == *:/tmp/docker-restore-auth.sh:ro ]]; then export RESTORE=1; fi
    shift
  done
  shift
  [[ $RESTORE == 1 ]] || exit 51
  path=/tmp/docker-restore-auth.sh
  "\${@//$path/./docker-restore-auth.sh}" ;;
*) exit 52 ;;
esac`
  );
  await put('solve', '#!/bin/bash\nprintf "%s\\0" "$@" > "$HOME/argv"');
  const script = resolve('docker-solve.sh');
  const args = ['one two', '', 'literal $HOME', '--token', 'dummy-canary'];
  const { stdout } = await invoke(script, {}, args);
  assert.doesNotMatch(stdout, /dummy-canary/);
  assert.equal(await readFile(join(root, 'argv'), 'utf8'), args.join('\0') + '\0');
  await assert.rejects(invoke(script, { LIST_STATUS: '3' }), { code: 3 });
  await put('.persisted-configs/gh/hosts.yml', 'dummy');
  await assert.rejects(invoke(script, { GH_STATUS: '1' }));
});

test('Gitpod image fails if neither theorem prover is usable and reports a verified fallback', async t => {
  const { put, invoke } = await workspace(t);
  const file = await readFile('.gitpod.Dockerfile', 'utf8');
  const setup = file
    .split('\n')
    .filter(line => /^RUN .*opam (repo|env|install|exec)/.test(line))
    .map(line => line.slice(4));
  assert.ok(setup.length);
  await put(
    'opam',
    `#!/bin/bash
case "$1 $2" in
  "repo add") exit "\${REPO_STATUS:-0}" ;;
  "install rocq-prover") exit 1 ;;
  "install coq") exit "\${COQ_STATUS:-0}" ;;
  "exec --") [[ $3 == coqc ]] && exit "\${PROBE_STATUS:-0}"; exit 1 ;;
esac`
  );
  await put('build', 'set -e\n' + setup.join('\n'));
  for (const key of ['REPO_STATUS', 'COQ_STATUS', 'PROBE_STATUS']) await assert.rejects(invoke('build', { [key]: '1' }));
  const result = await invoke('build');
  assert.match(result.stderr, /Coq/);
});

test('Compose runs one restoration before the installed solver even when command arguments are overridden', async t => {
  const { root, put } = await workspace(t);
  const service = parse(await readFile('docker-compose.yml', 'utf8')).services['hive-mind-solver'];
  assert.ok(service.volumes.includes('./docker-restore-auth.sh:/tmp/docker-restore-auth.sh:ro'));
  assert.ok(service.volumes.includes('./scripts/copy-auth-config.sh:/tmp/scripts/copy-auth-config.sh:ro'));
  assert.equal(service.depends_on['formal-ai'].condition, 'service_healthy');
  const [shell, ...prefix] = service.entrypoint.map(value => value.replaceAll('$$', () => '$').replace('/tmp/docker-restore-auth.sh', './docker-restore-auth.sh'));
  assert.equal(shell, 'bash');
  await put('solve', '#!/bin/bash\nprintf "%s\\0" "$@" > "$HOME/argv"');
  for (const name of ['claude', 'claude-code', 'gh']) await mkdir(join(root, '.persisted-configs', name), { recursive: true });
  const args = ['https://github.com/o/r/issues/12', '--model', 'formal-ai', 'one two', '', 'literal $HOME'];
  const runService = () => run(shell, [...prefix, ...args], { cwd: root, env: { HOME: root, PATH: root + ':/usr/bin:/bin' } });
  assert.equal(prefix[0], '-c');
  await runService();
  assert.equal(await readFile(join(root, 'argv'), 'utf8'), args.join('\0') + '\0');
  await rm(join(root, 'argv'));
  await put('.persisted-configs/gh/other', 'incomplete');
  await assert.rejects(runService());
  await assert.rejects(stat(join(root, 'argv')), { code: 'ENOENT' });
  await put('.persisted-configs/gh/hosts.yml', 'dummy');
  await put('.persisted-configs/claude/profile', 'dummy');
  await runService();
  assert.doesNotMatch(await readFile(join(root, 'profiles'), 'utf8'), /--watch/);
});

test('image builds never publish an unverified opam after a denied release lookup', async t => {
  const { root, put, invoke } = await workspace(t);
  await put('uname', '#!/bin/sh\necho x86_64');
  await put(
    'curl',
    `#!/bin/bash
printf '%s\\0' "$@" >> "$HOME/requests"
printf '\\n' >> "$HOME/requests"
case "$*" in
  *releases/latest*|*releases/download/2.6.1/*) exit 22 ;;
  *releases/assets/*) [[ -z "$DENY_API" ]] || exit 22 ;;
esac
while [[ "$1" != -o ]]; do shift || exit 1; done
printf '#!/bin/sh\\ntouch "$HOME/ran"\\necho 2.6.1\\n' > "$2"`
  );
  for (const file of ['Dockerfile', 'Dockerfile.dind', 'coolify/Dockerfile']) {
    const source = await readFile(file, 'utf8');
    const [block] = source.match(/^ARG OPAM_VERSION=.+\nRUN --mount=type=bind,source=scripts\/install-image-opam\.sh,.+$/m);
    await put(
      'build',
      block
        .replace(/^ARG /m, '')
        .replace(/^RUN (?:--mount=\S+ )?/m, '')
        .replaceAll('/home/box', '"$HOME"')
        .replace('/tmp/install-image-opam.sh', 'scripts/install-image-opam.sh')
    );
    await put('.local/bin/opam', 'previous');
    await put('requests', '');
    await assert.rejects(invoke('build'), /opam checksum verification failed/);
    assert.equal(await readFile(join(root, '.local/bin/opam'), 'utf8'), 'previous');
    await assert.rejects(stat(join(root, 'ran')), { code: 'ENOENT' });
    const requests = (await readFile(join(root, 'requests'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => line.split('\0').slice(0, -1));
    assert.equal(requests.length, 2);
    assert.equal(requests[0].at(-1), 'https://github.com/ocaml/opam/releases/download/2.6.1/opam-2.6.1-x86_64-linux');
    assert.deepEqual(requests[1].slice(-3), ['-H', 'Accept: application/octet-stream', 'https://api.github.com/repos/ocaml/opam/releases/assets/618596372']);
  }
  await assert.rejects(invoke('build', { DENY_API: '1' }), { code: 22 });
  assert.equal(await readFile(join(root, '.local/bin/opam'), 'utf8'), 'previous');
  await assert.rejects(invoke('scripts/install-image-opam.sh', {}, ['unknown', root]), /Missing opam release checksums/);
  await put('sha256sum', '#!/bin/sh\ngrep -q "^b533d393a6967150d6ef41cb3d71e147e93ecbabeb59e921aa412c0ae79ebe3d  "');
  await invoke('build');
  assert.equal((await stat(join(root, 'ran'))).isFile(), true);
  assert.match(await readFile(join(root, '.local/bin/opam'), 'utf8'), /echo 2.6.1/);
});
