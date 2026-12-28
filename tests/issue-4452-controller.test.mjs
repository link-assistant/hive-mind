/** @hive-mind-test-suite default */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { fork } from 'node:child_process';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { createController } from '../src/hive-manager/maintenance/controller.mjs';
import { launchBotWithRetry } from '../src/lib/telegram/bot-launcher.mjs';

test('handover never clears pending updates at webhook deletion', async () => {
  let received;
  await launchBotWithRetry(
    {
      telegram: {
        deleteWebhook: async data => {
          received = data;
        },
      },
      launch: async () => {},
    },
    { dropPendingUpdates: false }
  );
  assert.equal(received.drop_pending_updates, false);
});

test('single-owner activation, failed staging, crash rollback and journal recovery', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'controller-'));
  const state = { active: ['solve', 'recovery-2'], queue: ['waiting'], completed: [] };
  await writeFile(dir + '/package.json', '{"version":"1.0.0"}');
  await writeFile(dir + '/state', JSON.stringify(state));
  let probes = 0;
  const setup = () =>
    createController({
      dir,
      base: dir,
      deadline: 4000,
      install: async (_, v) => {
        if (v === '5.0.0') throw new Error('download');
        return v;
      },
      check: async root => {
        if (root === '6.0.0' && ++probes === 2) throw Object.assign(new Error('health check refused', { cause: new Error('unknown reply') }), { stderr: 'access failed API_TOKEN=SYNTHETIC_SECRET_123456789' });
        if (root === '4.0.0') throw new Error('schema');
      },
      inspect: async () => ({}),
      launch: file => fork(new URL('../experiments/issue-4452-controller.mjs', import.meta.url), [dir, file.startsWith(dir) ? '1.0.0' : file.split('/')[0]], { execArgv: [] }),
    });
  let controller = setup();
  t.after(async () => {
    await controller.shutdown();
    await rm(dir, { recursive: true, force: true });
  });
  await controller.boot();
  const first = controller.status();
  assert.equal(first.healthy, true);
  const { operate } = controller;
  assert.equal((await operate('plan', '2.0.0')).desired, '2.0.0');
  for (const version of ['latest', '4.0.0', '5.0.0']) {
    await assert.rejects(operate('apply', version));
    assert.equal(controller.status().controller, first.controller);
  }
  state.completed.push(state.active.shift());
  await writeFile(dir + '/state', JSON.stringify(state));
  const apply = operate('apply', '2.0.0');
  await assert.rejects(operate('apply', '3.0.0'), /busy/);
  const second = await apply;
  assert.notEqual(second.controller, first.controller);
  assert.equal(second.supervisor, first.supervisor);
  assert.equal(second.running.version, '2.0.0');
  assert.equal((await operate('verify')).healthy, true);
  await assert.rejects(operate('apply', '3.0.0'), /activating/);
  assert.equal(controller.status().running.version, '2.0.0');
  assert.equal(controller.status().diagnosis.causes[0].exitCode, 1);
  await assert.rejects(operate('apply', '6.0.0'), /verifying.*health check refused.*access failed.*unknown reply/);
  assert.equal(controller.status().diagnosis.restored, '2.0.0');
  assert.doesNotMatch(JSON.stringify(controller.status()), /SYNTHETIC_SECRET/);
  await controller.shutdown();
  controller = setup();
  await controller.boot();
  assert.equal(controller.status().running.version, '2.0.0');
  assert.equal((await controller.operate('rollback')).running.version, '1.0.0');
  const owners = (await readFile(dir + '/owners', 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  assert.deepEqual(
    owners.map(o => o.version),
    ['1.0.0', '2.0.0', '2.0.0', '6.0.0', '2.0.0', '2.0.0', '1.0.0']
  );
  for (const row of owners.slice(1)) assert.deepEqual(row, { version: row.version, ...state });
});

import { serveController } from '../src/hive-manager/maintenance/controller-server.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, symlink } from 'node:fs/promises';
import { connect } from 'node:net';
import { once } from 'node:events';

// Optional integration with the installed OpenSSH server on stdin/stdout.
// No listening socket, permanent user keys or host configuration changes.
async function sshClient(t, env) {
  const sshd = process.env.HIVE_MIND_TEST_SSHD;
  if (!sshd) {
    await writeFile(join(env.HOME, 'ssh'), '#!/bin/bash\n[[ "$1 $2 $3" == "-T -- test-host" ]] || exit 16\nexec bash -c "$4"\n', { mode: 0o700 });
    return [];
  }
  const keys = await mkdtemp(join(homedir(), '.hive-ssh-test-'));
  t.after(() => rm(keys, { recursive: true, force: true }));
  // The host and client use separate key pairs and a private known hosts file.
  for (const path of [sshd, keys, env.HOME]) assert.match(path, /^\/[a-zA-Z0-9_./-]+$/);
  const searchPath = env.PATH.split(':')
    .filter(entry => /^\/[a-zA-Z0-9_./+-]+$/.test(entry))
    .join(':');
  const generate = name => promisify(execFile)('ssh-keygen', ['-q', '-t', 'ed25519', '-f', join(keys, name), '-N', '']);
  await generate('host');
  await generate('client');
  await writeFile(join(keys, 'hosts'), 'test-host ' + (await readFile(join(keys, 'host.pub'), 'utf8')));
  await writeFile(join(keys, 'server.conf'), ['HostKey ' + keys + '/host', 'AuthorizedKeysFile ' + keys + '/client.pub', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'DisableForwarding yes', 'AuthenticationMethods publickey', 'PermitTTY no', 'PermitRootLogin no', 'UsePAM no', 'UseDNS no', 'SetEnv HOME=' + env.HOME + ' PATH=' + searchPath + ' HIVE_MIND_STATE_DIR=' + env.HOME + ' npm_config_offline=true', ''].join('\n'));
  const config = join(keys, 'client.conf');
  await writeFile(config, ['Host test-host', 'StrictHostKeyChecking yes', 'UserKnownHostsFile ' + keys + '/hosts', 'GlobalKnownHostsFile /dev/null', 'IdentityFile ' + keys + '/client', 'IdentitiesOnly yes', 'BatchMode yes', 'ProxyCommand ' + sshd + ' -ie -f ' + keys + '/server.conf', ''].join('\n'));
  return ['--ssh-config', config];
}

test('host, SSH and container clients use one supervisor even after a caller exits', { timeout: 30000, skip: process.platform !== 'linux' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'control-'));
  const state = join(dir, 'controller');
  await mkdir(state, { mode: 0o700 });
  const socket = join(state, 'control.sock');
  const manager = join(dir, 'hive-manager');
  await symlink(join(process.cwd(), 'src/hive-manager/cli.sh'), manager);
  await writeFile(join(dir, 'docker'), '#!/bin/bash\n[[ "$1 $2 $3 $4 $5" == "exec --user box -i hive-mind" ]] || exit 15\nshift 5\nexec "$@"\n', { mode: 0o700 });
  const env = { PATH: dir + ':' + process.env.PATH, HOME: dir, HIVE_MIND_STATE_DIR: dir, npm_config_offline: 'true' };
  const exec = async (...args) => JSON.parse((await promisify(execFile)(manager, args, { env })).stdout);
  const stateData = { active: ['docker', 'screen', 'tmux', 'recovery-2'], queue: ['waiting'], completed: [] };
  await writeFile(dir + '/state', JSON.stringify(stateData));
  await writeFile(dir + '/package.json', '{"version":"1.0.0"}');
  let release;
  const stage = new Promise(resolve => {
    release = resolve;
  });
  const controller = createController({
    dir,
    base: dir,
    inspect: async () => ({}),
    install: async (_, version) => {
      if (version === '2.0.0') await stage;
      return version;
    },
    check: async () => {},
    launch: file => fork(new URL('../experiments/issue-4452-controller.mjs', import.meta.url), [dir, file.startsWith(dir) ? '1.0.0' : file.split('/')[0]], { execArgv: [] }),
  });
  const server = await serveController(controller, socket);
  t.after(async () => {
    release();
    server.close();
    await controller.shutdown();
    await rm(dir, { recursive: true, force: true });
  });
  await controller.boot();
  const inside = ['in-place'];
  const host = ['deploy', '--name', 'hive-mind', ...inside];
  const remote = [...(await sshClient(t, env)), '--host', 'test-host', ...host];
  for (const prefix of [inside, host, remote]) assert.equal((await exec(...prefix, 'status')).controller, controller.status().controller);
  const client = connect(socket);
  await once(client, 'connect');
  const installing = once(client, 'close');
  client.end('apply 2.0.0\n');
  await installing;
  assert.equal((await exec(...remote, 'status')).phase, 'staging');
  await assert.rejects(exec(...host, 'apply', '2.1.0'), err => /busy/.test(err.stdout));
  const completed = new Promise(resolve => {
    const poll = setInterval(() => {
      if (controller.status().phase === 'idle') {
        clearInterval(poll);
        resolve();
      }
    }, 10);
    t.after(() => clearInterval(poll));
  });
  release();
  await completed;
  assert.equal((await exec(...inside, 'verify')).running.version, '2.0.0');
  for (const prefix of [remote, host, inside]) {
    const installed = await exec(...prefix, 'apply', '2.1.0', 'gh-load-issue@1.0.0');
    assert.equal(installed.running.version, '2.1.0');
    assert.equal(installed.helpers['gh-load-issue'], '1.0.0');
    const restored = await exec(...prefix, 'rollback');
    assert.equal(restored.running.version, '2.0.0');
    assert.deepEqual(restored.helpers, {});
  }
});

import { matchesVersion } from '../src/hive-manager/maintenance/controller.mjs';
import { checkpointHandover } from '../src/lib/telegram/state/handover.mjs';
import { createSessionStore } from '../src/lib/sessions/store.mjs';

test('match the packaged release or the checkout with a Git revision only', () => {
  for (const version of ['2.63.6', '2.63.6.7830d92db']) assert.ok(matchesVersion(version, '2.63.6'));
  for (const version of ['2.63.60', '2.63.6.x', '2.63.6.7830d92db.extra', null]) assert.ok(!matchesVersion(version, '2.63.6'));
});

test('handover checks the durable attempt and refuses stale or missing monitors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'handover-'));
  const sessionStore = createSessionStore({ dir });
  t.after(async () => {
    await sessionStore.flush();
    await rm(dir, { recursive: true, force: true });
  });
  const sessionInfo = { sessionId: 'a', executionUuid: 'second', isolationBackend: 'docker' };
  const entry = { sessionName: 'worker', sessionInfo };
  let current = true;
  const reasons = [];
  const check = () => checkpointHandover({ report: reason => reasons.push(reason), sessionStore, busy: () => false, getActiveSessions: () => [entry], instanceState: { tick: async () => ({ state: {} }), checkpointCurrent: () => current } });
  assert.equal(await check(), false);
  sessionStore.persist('worker', sessionInfo);
  assert.equal(await check(), true);
  current = false;
  assert.equal(await check(), false);
  current = true;
  // A resume in the same execution still changes the attempt and receipts.
  sessionInfo.launchAttempt = 2;
  assert.equal(await check(), false);
  sessionStore.persist('worker', sessionInfo);
  assert.equal(await check(), true);
  sessionInfo.memoryReports = [{ number: 1, warningReceipt: 'saved', startedAt: '2026-12-27T09:19:14Z' }];
  assert.equal(await check(), false);
  sessionStore.persist('worker', sessionInfo);
  assert.equal(await check(), true);
  sessionInfo.messageThreadId = 3;
  assert.equal(await check(), false);
  sessionStore.persist('worker', sessionInfo);
  assert.equal(await check(), true);
  sessionInfo.executionUuid = 'third';
  assert.equal(await check(), false);
  delete sessionInfo.executionUuid;
  sessionStore.persist('worker', sessionInfo);
  assert.equal(await check(), false);
  delete sessionInfo.isolationBackend;
  assert.equal(await check(), false);
  await writeFile(sessionStore.snapshotPath, '{');
  assert.equal(await check(), false);
  assert.match(reasons.at(-1), /Handover checkpoint failed.*Could not read the bot session snapshot/);
});

import { runningTools, releaseInventory } from '../src/hive-manager/maintenance/controller-inventory.mjs';

test('inventory distinguishes a running executable from a replaced binary and separates release scopes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'inventory-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  await mkdir(join(dir, 'current'));
  await writeFile(join(dir, 'current/package.json'), JSON.stringify({ version: '2.0.0', bin: { 'hive-manager': 'cli' }, dependencies: { other: '^1.0.0' } }));
  await symlink(process.execPath, join(dir, 'node'));
  for (const pid of ['100', '101']) {
    await mkdir(join(dir, pid));
    await writeFile(join(dir, pid, 'comm'), 'node');
  }
  await symlink(process.execPath, join(dir, '100/exe'));
  const report = await runningTools({ node: '22.0.0' }, { proc: dir, path: dir });
  assert.equal(report.runningVersions[100], '22.0.0');
  assert.equal(report.runningVersions[101], 'unknown');
  const release = await releaseInventory(join(dir, 'current'), dir, '3.0.0', { HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG: '1.0.0' });
  assert.equal(release.releases.managerClient, '1.0.0');
  assert.equal(release.releases.stagedManager, '2.0.0');
  assert.equal(release.releases.desired, '3.0.0');
  assert.equal(release.workers.newDockerImageTag, '1.0.0');
  assert.equal(release.deps.other, 'unknown');
  assert.deepEqual(release.activation.controllerRestart, ['Telegram', 'controller CLIs', 'private dependencies', 'selected private gh- helpers']);
  assert.deepEqual(release.activation.drainAndReplace, ['supervisor', 'global manager', 'agent CLIs', 'worker images', 'runtime', 'global helpers', 'sidecars']);
  assert.equal(release.activation.versionSources.remoteClient, 'unknown');
  assert.equal(release.releases.nodeRuntime, process.versions.node);
  assert.match(release.activation.replacement, /drain queue/);
});

import { helperPins, readiness, stageHelpers, verifyHelpers } from '../src/hive-manager/maintenance/controller-components.mjs';
import { AGENTIC_CLI_TARGETS } from '../src/lib/agents/cli/agentic-cli-updater.mjs';

test('registry inventory uses selected credentials without exposing probe output or assuming auth', async () => {
  const calls = [];
  const env = { HIVE_MIND_CONTROLLER_HOSTS: 'gitlab,bitbucket', HIVE_MIND_CONTROLLER_TOOLS: 'codex,antigravity,claude', HIVE_MIND_CODEX_CLI_VERSION: '2.0.0' };
  const report = await readiness(env, {
    full: true,
    auth: async name => {
      calls.push(name);
      if (name === 'bitbucket') throw new Error('private');
    },
    run: async (tool, args) => {
      if (args[0] === 'auth') throw new Error('private');
      return { stdout: '2.0.0' };
    },
  });
  assert.deepEqual(calls, ['gitlab', 'bitbucket']);
  for (const target of AGENTIC_CLI_TARGETS) assert.equal(report.tools[target.binary], '2.0.0');
  assert.equal(report.tools.glab, '2.0.0');
  assert.deepEqual(report.failures, ['bitbucket', 'claude']);
  assert.equal(report.desiredTools.codex, '2.0.0');
  assert.equal(report.toolAuth.codex, 'authenticated');
  assert.match(report.toolAuth.antigravity, /unknown/);
  assert.doesNotMatch(JSON.stringify(report), /private/);
  await assert.rejects(readiness({ HIVE_MIND_CONTROLLER_TOOLS: 'missing' }), /Unknown/);
});

test('private helpers expose only selected exact versions and verify their package and binary', async t => {
  for (const spec of ['gh@1.0.0', 'codex@2.1.1', 'gh-other@1.2.3', 'gh-load-issue@latest', 'gh-load-issue@1.0.0,gh-load-issue@1.1.0', 'gh-load-issue@^2.1.0']) assert.throws(() => helperPins(spec), /Drain/);
  const helpers = helperPins('gh-load-issue@1.0.0');
  const root = await mkdtemp(join(tmpdir(), 'helper-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await stageHelpers(root, helpers, async (file, args) => {
    assert.equal(file, 'npm');
    assert.ok(args.includes('--ignore-scripts'));
    assert.equal(args.at(-1), 'gh-load-issue@1.0.0');
    const dir = join(args[2], 'node_modules');
    await mkdir(join(dir, 'gh-load-issue'), { recursive: true });
    await mkdir(join(dir, '.bin'));
    await writeFile(join(dir, 'gh-load-issue/package.json'), '{"name":"gh-load-issue","version":"1.0.0"}');
    await writeFile(join(dir, 'gh-load-issue/cli.mjs'), '#!/usr/bin/env sh\nconsole.log("1.0.0")\n', { mode: 0o700 });
    await symlink('../gh-load-issue/cli.mjs', join(dir, '.bin/gh-load-issue'));
  });
  const env = { PATH: join(root, '.hive-helpers/bin') + ':' + process.env.PATH };
  await verifyHelpers(root, helpers, env);
  await assert.rejects(
    verifyHelpers(root, helpers, env, async () => ({ stdout: '2.0.0' })),
    /mismatch/
  );
});
