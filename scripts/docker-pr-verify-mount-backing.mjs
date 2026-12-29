// Required integration gate for the selected release-shaped PR images.
// This checks the installed launcher against the host and nested daemons;
// Native controls cover credential publication, selected Claude history and
// default-authority concurrent Claude refresh against a strict rotating provider.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startDetachedDockerPull } from '../src/lib/docker/pull-detached.mjs';
import { TASK_IMAGE_PULL_TIMEOUT_MS } from '../src/lib/cli/tasks/image-refresh.mjs';
import { waitForPackagedDockerDaemon } from './lib/docker-pr-daemon-ready.mjs';
import { resolveRouterSidecarImage } from '../src/lib/router/isolation.mjs';

const execute = promisify(execFile);
const docker = (args, budget = 60_000) => execute('docker', args, { maxBuffer: 1024 * 1024, signal: AbortSignal.timeout(budget) });
const selectedImage = process.argv[2] ?? 'all';
const imageVariants = [
  { name: 'standard', variant: 'host', image: `${process.env.IMAGE_NAME || 'konard/hive-mind'}:test` },
  { name: 'dind', variant: 'nested', image: `${process.env.DIND_IMAGE_NAME || 'konard/hive-mind-dind'}:test` },
].filter(({ name }) => selectedImage === 'all' || selectedImage === name);
if (!imageVariants.length) throw new Error(`Unknown Docker image variant ${selectedImage}`);

const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-packaged-mounts-'));
const probeImage = process.env.HIVE_MOUNT_TEST_IMAGE || 'node:24-alpine';
// The Gemini native history adapter requires util-linux flock's timed locks.
const geminiImage = process.env.HIVE_MOUNT_TEST_GEMINI_IMAGE || 'node:24-bookworm-slim';
const geminiFixture = fileURLToPath(new URL('../experiments/issue-3785', import.meta.url));
const handover = fileURLToPath(new URL('../experiments/issue-4452-handover.mjs', import.meta.url));
const script = fileURLToPath(new URL('./verify-mounted-task-backing.mjs', import.meta.url));
const dataScript = fileURLToPath(new URL('./verify-mounted-tool-data.mjs', import.meta.url));
const codexAuthScript = fileURLToPath(new URL('./verify-mounted-codex-auth.mjs', import.meta.url));
const stockCodexScript = fileURLToPath(new URL('../experiments/issue-4248/stock-codex.mjs', import.meta.url));
const claudeAuthScript = fileURLToPath(new URL('./verify-mounted-claude-auth.mjs', import.meta.url));
const claudeHistoryScript = fileURLToPath(new URL('./verify-mounted-claude-history.mjs', import.meta.url));
const claudeRefreshScript = fileURLToPath(new URL('./verify-mounted-claude-refresh.mjs', import.meta.url));
const nativeRuntimeHelper = fileURLToPath(new URL('./lib/mounted-native-runtime.mjs', import.meta.url));
// Issue #3785 (PR review): installed-tool capability lifecycle gate.
const lifecycleScripts = ['verify-capability-lifecycle.mjs', 'lib/capability-lifecycle-provider.mjs', 'lib/capability-lifecycle-state.mjs'].map(name => [fileURLToPath(new URL(`./${name}`, import.meta.url)), `/${name}`]);
const routerImage = resolveRouterSidecarImage(process.env);
// The host daemon resolves Router bind sources on the host, so the lifecycle
// fixture lives at the same absolute path on both sides.
const lifecycleFixture = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-lifecycle-parent-'));
await fs.chmod(lifecycleFixture, 0o777);
const socket = '/var/run/docker.sock';
const socketGroup = String((await fs.stat(socket)).gid);
try {
  const historyDirectories = ['sessions', 'archived_sessions', 'thread-writer-locks', 'rollout-migrations'];
  for (const directory of historyDirectories) await fs.mkdir(path.join(fixture, 'home/.codex', directory), { recursive: true });
  for (const relative of ['', 'home', 'home/.codex', ...historyDirectories.map(directory => `home/.codex/${directory}`)]) await fs.chmod(path.join(fixture, relative), 0o777);
  for (const image of new Set([probeImage, geminiImage, routerImage])) {
    try {
      await docker(['image', 'inspect', '--format', '{{.Id}}', image]);
    } catch {
      await startDetachedDockerPull(['pull', image], { timeoutMs: TASK_IMAGE_PULL_TIMEOUT_MS });
    }
  }
  if (imageVariants.some(({ variant }) => variant === 'nested')) {
    await docker(['image', 'save', '-o', path.join(fixture, 'probe-image.tar'), probeImage]);
    await docker(['image', 'save', '-o', path.join(fixture, 'gemini-image.tar'), geminiImage]);
    await docker(['image', 'save', '-o', path.join(fixture, 'router-image.tar'), routerImage], 300_000);
  }
  for (const { variant, image } of imageVariants) {
    if (variant === 'host') {
      const { stdout } = await execute('bash', ['experiments/issue-4311-local-deploy.sh', image]);
      process.stdout.write(stdout);
    }
    for (const directory of historyDirectories) for (const index of [0, 1]) await fs.rm(path.join(fixture, `home/.codex/${directory}/task-${index}`), { force: true });
    const name = `hive-packaged-mount-${randomUUID()}`;
    try {
      const args = ['run', '--detach', '--pull', 'never', '--name', name, '--env', 'DIND_HOST_PASSTHROUGH=off', '--mount', `type=bind,source=${fixture},target=/mount-fixture`, '--mount', `type=bind,source=${script},target=/verify-mounted-task-backing.mjs,readonly`];
      args.push('--mount', `type=bind,source=${dataScript},target=/verify-mounted-tool-data.mjs,readonly`);
      args.push('--mount', `type=bind,source=${codexAuthScript},target=/verify-mounted-codex-auth.mjs,readonly`);
      args.push('--mount', `type=bind,source=${stockCodexScript},target=/verify-stock-codex.mjs,readonly`);
      args.push('--mount', `type=bind,source=${claudeAuthScript},target=/verify-mounted-claude-auth.mjs,readonly`);
      args.push('--mount', `type=bind,source=${claudeHistoryScript},target=/verify-mounted-claude-history.mjs,readonly`);
      args.push('--mount', `type=bind,source=${claudeRefreshScript},target=/verify-mounted-claude-refresh.mjs,readonly`);
      args.push('--mount', `type=bind,source=${nativeRuntimeHelper},target=/lib/mounted-native-runtime.mjs,readonly`);
      args.push('--mount', `type=bind,source=${geminiFixture},target=/verify-gemini-storage-fixture,readonly`);
      for (const [source, target] of lifecycleScripts) args.push('--mount', `type=bind,source=${source},target=${target},readonly`);
      if (variant === 'host') args.push('--mount', `type=bind,source=${lifecycleFixture},target=${lifecycleFixture}`);
      if (variant === 'host') args.push('--group-add', socketGroup, '--mount', `type=bind,source=${socket},target=${socket}`);
      else args.push('--privileged');
      args.push('--mount', `type=bind,source=${handover},target=/probe.mjs,readonly`, '--env', 'HIVE_MIND_STATE_DIR=/tmp/hive-switch-client', '--env', `HIVE_HANDOVER_IMAGE=${geminiImage}`, '--env', `HIVE_HANDOVER_PARENT=${variant === 'host' ? lifecycleFixture : '/tmp'}`);
      args.push(image, 'sleep', 'infinity');
      await docker(args);
      await waitForPackagedDockerDaemon({ docker, name, variant });
      if (variant === 'nested') {
        await docker(['exec', name, 'docker', 'image', 'load', '-i', '/mount-fixture/probe-image.tar']);
        await docker(['exec', name, 'docker', 'image', 'load', '-i', '/mount-fixture/gemini-image.tar']);
        await docker(['exec', name, 'docker', 'image', 'load', '-i', '/mount-fixture/router-image.tar'], 300_000);
      }
      // Run after loading the local Debian task image and before any other
      // probes. The enclosing finally owns the disposable root.
      const root = (await docker(['inspect', '--format', '{{.Id}}', name])).stdout.trim();
      const replay = await execute('bash', ['scripts/verify-controller-handover.sh', '--daemon', root]).catch(error => {
        process.stdout.write(error.stdout ?? '');
        throw error;
      });
      process.stdout.write(`${variant}: ${replay.stdout}`);
      const expectedHome = variant === 'host' ? path.join(fixture, 'home') : '/mount-fixture/home';
      const result = await docker(['exec', '--env', `HIVE_MOUNT_TEST_IMAGE=${probeImage}`, '--env', `HIVE_MOUNT_TEST_EXPECTED_HOME=${expectedHome}`, name, 'bash', '-lc', 'node --max-old-space-size=128 /verify-mounted-task-backing.mjs "$(command -v hive)"'], 120_000);
      process.stdout.write(`${variant}: ${result.stdout}`);
      // The small filesystem fixture has Node but no search binary. Exercise
      // the executable actually installed in this release image, mounted from
      // the shared fixture in the selected daemon's filesystem namespace.
      await fs.rm(path.join(fixture, 'rg'), { force: true });
      await docker(['cp', `${name}:/home/box/.local/bin/rg`, path.join(fixture, 'rg')]);
      const searchSource = path.join(path.dirname(expectedHome), 'rg');
      const dataResult = await docker(['exec', '--env', `HIVE_MOUNT_TEST_IMAGE=${probeImage}`, '--env', `HIVE_MOUNT_TEST_EXPECTED_HOME=${expectedHome}`, '--env', `HIVE_MOUNT_TEST_SEARCH_SOURCE=${searchSource}`, name, 'bash', '-lc', 'node --max-old-space-size=128 /verify-mounted-tool-data.mjs "$(command -v hive)"'], 120_000).catch(async error => {
        // These fixtures contain synthetic values only. Preserve their bounded
        // private diagnostics before finally removes the disposable container.
        const diagnostic = path.join(process.env.RUNNER_TEMP || os.tmpdir(), `hive-tool-data-${variant}-${randomUUID()}.log`);
        await docker(['cp', `${name}:/tmp/hive-tool-data-gate-private.log`, diagnostic])
          .then(() => fs.chmod(diagnostic, 0o600))
          .catch(() => {});
        throw error;
      });
      process.stdout.write(`${variant}: ${dataResult.stdout}`);
      const stockCodexResult = await docker(['exec', name, 'bash', '-lc', 'export HIVE_MOUNT_TEST_HIVE_SOURCE="$(dirname "$(dirname "$(readlink -f "$(command -v hive)")")")"; node --max-old-space-size=128 /verify-stock-codex.mjs codex --image-wrapper'], 120_000);
      process.stdout.write(`${variant}: ${stockCodexResult.stdout}`);
      if (process.env.HIVE_MIND_BUILD_CUSTOM_CODEX === 'true') {
        const codexAuthResult = await docker(['exec', '--env', `HIVE_MOUNT_TEST_IMAGE=${probeImage}`, name, 'bash', '-lc', 'node --max-old-space-size=128 /verify-mounted-codex-auth.mjs "$(command -v hive)"'], 120_000);
        process.stdout.write(`${variant}: ${codexAuthResult.stdout}`);
      }
      const claudeAuthResult = await docker(['exec', '--env', `HIVE_MOUNT_TEST_IMAGE=${probeImage}`, name, 'bash', '-lc', 'node --max-old-space-size=128 /verify-mounted-claude-auth.mjs "$(command -v hive)"'], 120_000);
      process.stdout.write(`${variant}: ${claudeAuthResult.stdout}`);
      // Peers must reach the synthetic provider in the root's loopback namespace.
      const historyNetwork = variant === 'host' ? `container:${name}` : 'host';
      for (const legacy of [true, false]) {
        const historyCommand = `node --max-old-space-size=128 /verify-mounted-claude-history.mjs "$(command -v hive)"${legacy ? ' --expect-legacy-history-gap' : ''}`;
        const historyResult = await docker(['exec', '--env', `HIVE_MOUNT_TEST_IMAGE=${probeImage}`, '--env', `HIVE_MOUNT_TEST_NETWORK=${historyNetwork}`, '--env', 'HIVE_MOUNT_TEST_DIAGNOSTICS=1', name, 'bash', '-lc', historyCommand], 120_000);
        process.stdout.write(`${variant}: ${historyResult.stdout}`);
      }
      // Issue #3785: default (migrated) authority, concurrent root/two-peer native
      // refresh against a strict rotating provider, with a file-only control.
      const diagnostics = process.env.HIVE_MIND_CI_VERBOSE === 'true' ? ['--env', 'HIVE_MOUNT_TEST_DIAGNOSTICS=1'] : [];
      const refreshResult = await docker(['exec', ...diagnostics, '--env', `HIVE_MOUNT_TEST_IMAGE=${probeImage}`, '--env', `HIVE_MOUNT_TEST_NETWORK=${historyNetwork}`, name, 'bash', '-lc', 'node --max-old-space-size=128 /verify-mounted-claude-refresh.mjs "$(command -v hive)"'], 360_000);
      if (diagnostics.length) process.stderr.write(refreshResult.stderr);
      process.stdout.write(`${variant}: ${refreshResult.stdout}`);
      const geminiCommand = `set -euo pipefail
        launcher=$(command -v hive)
        hive_source=$(dirname "$(dirname "$(readlink -f "$launcher")")")
        native_root=$(node --max-old-space-size=128 --input-type=module -e 'import {pathToFileURL} from "node:url";const {verifyNativeGeminiCommand}=await import(pathToFileURL(process.argv[1]+"/lib/agents/native/native-gemini-command.mjs"));process.stdout.write((await verifyNativeGeminiCommand()).root)' "$hive_source")
        python3 /verify-gemini-storage-fixture/verify-gemini-tls-proxy.py
        python3 /verify-gemini-storage-fixture/probe-gemini-native-cli.py "$native_root" --history --docker-storage --docker-launcher "$launcher" --docker-network "$HIVE_MOUNT_TEST_NETWORK" --diagnostics /mount-fixture/gemini-native-storage.log`;
      const geminiResult = await docker(['exec', '--env', `HIVE_MOUNT_TEST_GEMINI_IMAGE=${geminiImage}`, '--env', `HIVE_MOUNT_TEST_NETWORK=${historyNetwork}`, '--env', 'TMPDIR=/mount-fixture', '--env', 'PYTHONDONTWRITEBYTECODE=1', '--env', 'HIVE_MOUNT_TEST_DIAGNOSTICS=1', name, 'bash', '-lc', geminiCommand], 360_000).catch(async error => {
        // Synthetic fixture only; omit native conversation payloads and bound each line.
        const tail = await docker(['exec', name, 'tail', '-c', '16384', '/mount-fixture/gemini-native-storage.log']).catch(() => ({ stdout: '' }));
        const lines = tail.stdout.split('\n').filter(line => !line.includes('native-gemini-output'));
        process.stdout.write(`${variant}: ${error.stdout ?? ''}${lines.map(line => `${variant}: gemini diagnostics: ${line.slice(0, 400)}`).join('\n')}\n`);
        throw error;
      });
      process.stdout.write(`${variant}: ${geminiResult.stdout}`);
      for (const directory of historyDirectories) for (const index of [0, 1]) assert.equal(await fs.readFile(path.join(fixture, `home/.codex/${directory}/task-${index}`), 'utf8'), 'persisted');
      // Last: it installs previous CLI releases into its own synthetic home and
      // restarts the Router sidecar on an internal-only upstream network.
      const lifecycleParent = variant === 'host' ? lifecycleFixture : '/tmp';
      const lifecycleResult = await docker(['exec', '--env', `HIVE_LIFECYCLE_FIXTURE=${lifecycleParent}`, '--env', 'HIVE_LIFECYCLE_BASELINE_HOME=/home/box', '--env', `HIVE_MIND_ROUTER_IMAGE=${routerImage}`, name, 'bash', '-lc', 'node --max-old-space-size=256 /verify-capability-lifecycle.mjs "$(command -v hive)"'], 1_200_000).catch(error => {
        process.stdout.write(`${variant}: ${error.stdout ?? ''}`);
        throw error;
      });
      process.stdout.write(`${variant}: ${lifecycleResult.stdout}`);
    } finally {
      // The lifecycle gate's files belong to the container user.
      await docker(['exec', name, 'bash', '-c', `rm -rf ${variant === 'host' ? lifecycleFixture : '/tmp'}/hive-capability-lifecycle-*`]).catch(() => {});
      await docker(['rm', '-f', name]).catch(() => {});
    }
  }
} finally {
  await fs.rm(fixture, { recursive: true, force: true });
  await fs.rm(lifecycleFixture, { recursive: true, force: true }).catch(error => process.stderr.write(`lifecycle fixture cleanup: ${error.code}\n`));
}
