/** With Docker and start-command on PATH: node experiments/issue-4200-docker-git-config.mjs */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { log } from 'node:console';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { refreshTaskImage, TASK_IMAGE_PULL_POLICY_ENV } from '../src/lib/cli/tasks/image-refresh.mjs';
import { executeWithIsolation, findStartCommandBinary, isTerminalSessionStatus } from '../src/lib/docker/isolation/index.mjs';

const run = promisify(execFile);
const docker = async args => (await run('docker', args)).stdout.trim();
const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-git-config-smoke-'));
const appFolder = path.join(fixture, 'start');
const image = `hive-git-config-smoke:${randomUUID()}`;
const workerImage = 'hive-codex-worker:' + randomUUID();
const containers = [];
const detachedSessions = new Set();
const config = name => `[user]\n  name = ${name}\n  email = task@example.invalid\n`;
const makeHome = async name => {
  const homeDir = path.join(fixture, name);
  await fs.mkdir(homeDir);
  return homeDir;
};

async function waitForDetachedSessions() {
  if (!detachedSessions.size) return;
  const require = createRequire(await fs.realpath(await findStartCommandBinary()));
  const executionStore = await import(pathToFileURL(require.resolve('start-command/execution-store')).href);
  const { ExecutionStore, LockManager } = executionStore.default ?? executionStore;
  const store = new ExecutionStore({ appFolder, useLinks: false });
  const lock = new LockManager(store.lockFilePath);
  const pending = new Set(detachedSessions);
  // Docker exit precedes start-command's detached write. Read the stored
  // records under the same lock so the writer finishes its index updates too.
  for (let attempt = 0; attempt < 30; attempt++) {
    if (lock.acquire(250)) {
      try {
        for (const record of store.getAll()) {
          if (record.endTime && isTerminalSessionStatus(record.status)) pending.delete(record.options?.sessionName);
        }
        if (!pending.size) return;
      } finally {
        lock.release();
      }
    }
    await delay(250);
  }
  assert.fail(`start-command did not finish writing results for ${[...pending].join(', ')}`);
}

try {
  await fs.writeFile(
    path.join(fixture, 'Dockerfile'),
    `FROM alpine:3.23
RUN apk add --no-cache git github-cli nodejs
RUN adduser -D -u ${process.getuid() || 1001} -h /home/box box
ENV HOME=/home/box
WORKDIR /home/box
USER box
RUN git config --global user.name stale-image-account`
  );
  await docker(['build', '--quiet', '--tag', image, fixture]);
  // A local build may have no registry digests. Require successful inspection
  // here because the launcher can still run after an advisory refresh failure.
  const inspected = await refreshTaskImage({ image, env: { [TASK_IMAGE_PULL_POLICY_ENV]: 'never' } });
  assert.equal(inspected.error, null);
  assert.match(inspected.digest, /^sha256:[0-9a-f]{64}$/u);
  process.env.START_TEMP_ROOT = fixture;
  process.env.START_APP_FOLDER = appFolder;

  const legacyHome = await makeHome('legacy');
  const legacy = path.join(legacyHome, '.gitconfig');
  await fs.writeFile(legacy, config('legacy-account'), { mode: 0o600 });
  await assert.rejects(docker(['run', '--rm', '--pull', 'never', '--network', 'none', '--mount', `type=bind,source=${legacy},target=/home/box/.gitconfig`, image, 'git', 'config', '--global', 'user.name', 'x']), error => error.code === 4 && /resource busy/iu.test(error.stderr), 'the old single-file bind fails when Git replaces its config');

  const managedHome = await makeHome('managed');
  const managedGit = path.join(managedHome, '.config/git/config');
  const stale = path.join(managedHome, '.gitconfig');
  await fs.mkdir(path.dirname(managedGit), { recursive: true });
  await fs.writeFile(managedGit, config('managed-account'));
  await fs.writeFile(stale, config('stale-host-account'));

  const custom = path.join(fixture, 'custom gitconfig');
  await fs.writeFile(custom, config('override-account'), { mode: 0o600 });

  // An unverifiable directory exercises the same fallback as Git state in
  // the writable layer of a launcher using the host Docker socket.
  const fallbackHome = await makeHome('fallback');
  const privateGit = path.join(fixture, 'private-git');
  const fallbackGit = path.join(fallbackHome, '.config/git/config');
  const fallbackLegacy = path.join(fallbackHome, '.gitconfig');
  await fs.mkdir(privateGit);
  await fs.mkdir(path.dirname(path.dirname(fallbackGit)));
  await fs.symlink(privateGit, path.dirname(fallbackGit));
  await fs.writeFile(fallbackGit, config('xdg-account'));
  await fs.writeFile(fallbackLegacy, config('layered-account'));

  for (const [expected, homeDir, override, afterUnset = ''] of [
    ['legacy-account', legacyHome, undefined],
    ['override-account', managedHome, custom],
    ['managed-account', managedHome, managedGit],
    ['xdg-account', fallbackHome, fallbackGit],
    ['layered-account', fallbackHome, undefined, 'xdg-account'],
  ]) {
    const sessionId = randomUUID();
    containers.push(sessionId);
    const env = { PATH: process.env.PATH, HIVE_MIND_DOCKER_ISOLATION_IMAGE: image, ...(override ? { GIT_CONFIG_GLOBAL: override } : {}) };
    const result = await executeWithIsolation(
      'sh',
      [
        '-ec',
        `
          test "$(git config --global user.name)" = "$1"
          test "$(env -u GIT_CONFIG_GLOBAL git config --global user.name)" = "$1"
          if [ -n "$GIT_CONFIG_GLOBAL" ]; then test ! -e "$HOME/.gitconfig"; fi
          git config --global user.name x
          test "$(env -u GIT_CONFIG_GLOBAL git config --global user.name)" = x
          git config --global --unset user.name
          test "$(git config --get user.name || true)" = "$2"
          GH_TOKEN=synthetic-fixture-token gh auth setup-git --hostname github.com
          git config --global --get-all credential.https://github.com.helper | grep -F 'gh auth git-credential'
          echo task-git-config-ok
        `,
        'git-config-smoke',
        expected,
        afterUnset,
      ],
      { backend: 'docker', tool: 'gemini', sessionId, homeDir, env }
    );
    assert.equal(result.success, true, result.error);
    detachedSessions.add(sessionId);
    const code = await docker(['wait', sessionId]);
    const output = await docker(['logs', sessionId]);
    assert.equal(code, '0', `Docker task for ${expected} exited with ${code}.\n${output}`);
    assert.match(output, /task-git-config-ok/u);
  }

  if (process.env.HIVE_MIND_CODEX_BINARY) {
    // Copy only the pinned binary and the files required for offline
    // preflight. No operator directories or test credentials in the image.
    const context = path.join(fixture, 'build');
    await fs.mkdir(context);
    await fs.copyFile(process.env.HIVE_MIND_CODEX_BINARY, path.join(context, 'codex'));
    for (const item of ['src', 'locales', 'node_modules/smol-toml', 'node_modules/lino-i18n', 'node_modules/intl-messageformat', 'node_modules/@formatjs', 'experiments/issue-4452-codex-runtime.mjs', 'experiments/issue-4452-admission.mjs', 'experiments/issue-4466/docker-admission.mjs']) {
      await fs.cp(item, path.join(context, 'app', item), { recursive: true });
    }
    await fs.writeFile(
      path.join(context, 'Dockerfile'),
      `FROM node:24-bookworm
RUN userdel node && useradd -m -u ${process.getuid() || 1001} -d /home/box box
COPY --chmod=0755 codex /opt/probe/stock/codex
COPY app /opt/probe
ENV HOME=/home/box HIVE_MIND_CODEX_BINARY=/opt/probe/stock/codex
WORKDIR /home/box
USER box
# Match the production image before Docker creates the nested bind targets.
RUN mkdir -m 0700 "$HOME/.codex" && touch "$HOME/.codex/config.toml"`
    );
    // Warm the same tag with a different image before a local replacement.
    await docker(['tag', image, workerImage]);
    const observe = () => refreshTaskImage({ image: workerImage, env: { [TASK_IMAGE_PULL_POLICY_ENV]: 'never' } });
    assert.equal((await observe()).imageId, inspected.imageId);
    await docker(['build', '--quiet', '--tag', workerImage, context]);
    const refreshed = await observe();
    assert.match(refreshed.warning, /Worker image replaced/);
    assert.equal(refreshed.pulled, false);
    const homeDir = await makeHome('worker');
    await fs.mkdir(path.join(homeDir, '.codex'), { mode: 0o700 });
    await fs.writeFile(path.join(homeDir, '.codex', 'auth.json'), '{}', { mode: 0o600 });
    await fs.writeFile(path.join(homeDir, '.codex', 'config.toml'), 'features.multi_agent_v2=true\n[agents]\nmax_concurrent_threads_per_session=256\n[agents.custom]\nconfig_file="private-role.toml"\n');
    const sessionId = randomUUID();
    containers.push(sessionId);
    const result = await executeWithIsolation('node', ['/opt/probe/experiments/issue-4466/docker-admission.mjs'], { backend: 'docker', tool: 'codex', sessionId, homeDir, env: { PATH: process.env.PATH, HIVE_MIND_DOCKER_ISOLATION_IMAGE: workerImage, [TASK_IMAGE_PULL_POLICY_ENV]: 'never' } });
    assert.equal(result.success, true, result.error);
    detachedSessions.add(sessionId);
    const code = await docker(['wait', sessionId]);
    const { stdout, stderr } = await run('docker', ['logs', sessionId]);
    assert.equal(await docker(['inspect', '--format', '{{.Image}}', sessionId]), refreshed.imageId);
    log('Verified replacement of a cached worker tag against the launched container image ID.');
    assert.equal(code, '0', stderr.slice(-2000));
    assert.match(stdout, /Docker stock worker verified 256/);
    log(stdout.trim());
  }

  const blockedSession = randomUUID();
  containers.push(blockedSession);
  const blocked = await executeWithIsolation('sh', ['-c', 'echo task-ran'], {
    backend: 'docker',
    tool: 'gemini',
    sessionId: blockedSession,
    homeDir: managedHome,
    env: { PATH: process.env.PATH, HIVE_MIND_DOCKER_ISOLATION_IMAGE: image, GIT_CONFIG_GLOBAL: legacyHome },
  });
  assert.equal(blocked.success, false);
  assert.match(blocked.error, /global Git config could not be copied/u);
  assert.equal(blocked.preparation.stage, 'git-config');
  assert.equal(blocked.preparation.code, 'EISDIR');
  assert.equal(blocked.preparation.retryable, false);
  detachedSessions.add(blockedSession);
  await assert.rejects(docker(['container', 'inspect', blockedSession]), /no such container/iu);

  assert.equal(await fs.readFile(legacy, 'utf8'), config('legacy-account'));
  assert.equal(await fs.readFile(custom, 'utf8'), config('override-account'));
  assert.equal(await fs.readFile(stale, 'utf8'), config('stale-host-account'));
  assert.equal(await fs.readFile(fallbackGit, 'utf8'), config('xdg-account'));
  assert.equal(await fs.readFile(fallbackLegacy, 'utf8'), config('layered-account'));
  const persisted = await fs.readFile(managedGit, 'utf8');
  assert.doesNotMatch(persisted, /name\s*=/u);
  assert.match(persisted, /gh auth git-credential/u);
} finally {
  for (const container of containers) await docker(['rm', '-f', container]).catch(() => {});
  try {
    await waitForDetachedSessions();
  } finally {
    if (process.env.HIVE_MIND_CODEX_BINARY) await docker(['image', 'rm', workerImage]).catch(() => {});
    await docker(['image', 'rm', image]).catch(() => {});
    await fs.rm(fixture, { recursive: true, force: true });
  }
}
log('Docker Git config smoke passed for legacy, custom, managed, and private XDG layouts.');
