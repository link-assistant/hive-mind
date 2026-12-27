// Only the supervisor owns the selected release. A client disconnecting during
// staging or cutover must never abandon the controller halfway through.
import { fork, execFile } from 'node:child_process';
import { mkdtemp, readFile, rename, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import semver from 'semver';
import { diagnoseFailure } from '../../lib/runtime/errors/diagnosis.mjs';
import { assertGhAuthenticatedInToolEnv } from '../../lib/github/auth/tool-env-gh-auth.mjs';

const exec = promisify(execFile);
const pkg = '@link-assistant/hive-mind';
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const script = root => join(root, 'src/cli/telegram-bot.mjs');
const envFor = root => ({ ...process.env, PATH: [join(root, 'node_modules/.bin'), join(root, '../../.bin'), process.env.PATH].join(':') });
const probe = { timeout: 30000, maxBuffer: 65536 };
const healthy = child => child?.health && child.health.monitoring && child.health.dispatch && Date.now() - child.health.lastPoll < 90000 && Date.now() - child.updated < 15000;

export function matchesVersion(reported, expected) {
  return reported === expected || (typeof reported === 'string' && reported.startsWith(expected + '.') && /^[a-f0-9]{7,40}$/.test(reported.slice(expected.length + 1)));
}

export async function stage(dir, version) {
  const prefix = await mkdtemp(join(dir, 'release-'));
  await exec('npm', ['install', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund', pkg + '@' + version], { timeout: 300000 });
  return join(prefix, 'node_modules', pkg);
}

export async function checkRelease(root, version, args) {
  const meta = await read(join(root, 'package.json'));
  const contract = await read(join(root, 'src/hive-manager/maintenance/controller.json'));
  if (meta.name !== pkg || (version && meta.version !== version) || !semver.satisfies(process.version, meta.engines.node) || contract.protocol !== 1 || contract.state !== 1) throw new Error('Incompatible release or state schema');
  const env = envFor(root);
  const result = await exec(process.execPath, [script(root), '--version'], { ...probe, env });
  if (!matchesVersion(result.stdout.trim(), meta.version)) throw new Error('Bot version mismatch');
  await exec(process.execPath, [script(root), ...args, '--dry-run'], { ...probe, env });
  await assertGhAuthenticatedInToolEnv({ toolEnv: env, tool: 'controller', run: (file, argv, options) => exec(file, argv, { ...options, ...probe }) });
  return meta.version;
}

export async function inventory(root) {
  const tools = {};
  for (const tool of ['node', 'bun', 'npm', 'gh', '$', 'codex', 'claude', 'agent', 'gemini', 'opencode']) {
    const result = await exec(tool, ['--version'], probe).catch(() => null);
    tools[tool] = result?.stdout.match(/\b\d+\.\d+\.\d+[\w.-]*/)?.[0] || 'unknown';
  }
  const processes = {};
  const pids = {};
  for (const name of await readdir('/proc').catch(() => [])) {
    if (!/^\d+$/.test(name)) continue;
    const comm = (await readFile('/proc/' + name + '/comm', 'utf8').catch(() => '')).trim();
    const key = Object.hasOwn(tools, comm) ? comm : 'other';
    if (key !== 'other') (pids[key] ||= []).push(Number(name));
    processes[key] = (processes[key] || 0) + 1;
  }
  const deps = {};
  for (const name of Object.keys((await read(join(root, 'package.json'))).dependencies || {})) {
    for (const path of [join(root, 'node_modules', name), join(root, '../..', name)]) {
      const meta = await read(join(path, 'package.json')).catch(() => null);
      deps[name] = meta?.version || 'unknown';
      if (meta) break;
    }
  }
  return { tools, processes, pids, deps, externalProcesses: 'Running versions unknown unless reported by the controller. Drain and replace image for supervisor, global tools, helpers and runtimes.', workers: 'Existing workers retain their workspace and installation. New Docker workers use the configured worker image. Image version unknown until launch.' };
}

export function createController({ dir, base, args = [], install = stage, check = checkRelease, launch = fork, inspect = inventory, deadline = 120000 }) {
  const journal = join(dir, 'selected.json');
  let selection,
    child,
    phase = 'boot',
    error = null,
    diagnosis = null,
    closing = false;
  const status = () => ({ phase, error, diagnosis, supervisor: process.pid, selected: selection?.version, rollback: selection?.previous?.version, controller: child?.pid, running: child?.health, healthy: Boolean(healthy(child)) });
  const save = async next => {
    await writeFile(journal + '.tmp', JSON.stringify(next), { mode: 0o600, flush: true });
    await rename(journal + '.tmp', journal);
    selection = next;
  };
  const wait = (worker, ready) =>
    new Promise((resolve, reject) => {
      const finish = reason => {
        clearTimeout(timer);
        worker.off('exit', exit);
        worker.off('message', message);
        worker.off('error', failed);
        if (reason) reject(reason instanceof Error ? reason : new Error(reason));
        else resolve();
      };
      const timer = setTimeout(() => finish('Controller deadline exceeded'), deadline);
      const failed = cause => finish(new Error('Controller process failed', { cause }));
      const exit = (exitCode, signal) => finish(ready ? Object.assign(new Error('Controller exited during startup'), { exitCode, signal }) : null);
      const message = m => {
        if (m?.type === 'busy') finish('Controller busy. Retry after dispatch or monitoring settles.');
        else if (ready && healthy(worker)) finish();
      };
      worker.on('message', message).once('exit', exit).once('error', failed);
    });
  async function start(release) {
    if (child || closing) throw new Error('Cannot overlap controllers');
    const worker = launch(script(release.root), args, { env: { ...envFor(release.root), HIVE_CONTROLLER_PROTOCOL: '1' }, execArgv: [] });
    child = worker;
    worker.on('message', m => {
      if (m?.type === 'health' && matchesVersion(m.version, release.version)) {
        worker.health = m;
        worker.updated = Date.now();
      }
    });
    worker.on('error', () => {
      worker.health = null;
    });
    worker.once('exit', () => {
      if (child !== worker) return;
      child = null;
      if (phase === 'idle' && !closing)
        void restore().catch(() => {
          phase = 'offline';
        });
    });
    await wait(worker, true);
  }
  async function stop(handover = false) {
    if (!child) return;
    const worker = child;
    if (handover && !worker.connected) throw new Error('Controller disconnected');
    const exited = wait(worker, false);
    if (handover && worker.connected)
      worker.send('handover', err => {
        if (err && child === worker) worker.emit('error', err);
      });
    else worker.kill('SIGTERM');
    await exited;
  }
  async function restore() {
    phase = 'restoring';
    error = 'Controller lost. Restoring last known working release.';
    const release = selection.previous || selection;
    await stop();
    await start(release);
    await save({ root: release.root, version: release.version });
    phase = 'idle';
  }
  async function operate(action, version) {
    if (action === 'status') return status();
    if (phase !== 'idle' || closing) throw new Error('Update busy or controller offline');
    if (!['verify', 'plan', 'apply', 'rollback'].includes(action)) throw new Error('Unknown operation');
    if (['apply', 'plan'].includes(action) && (!version || semver.valid(version) !== version)) throw new Error('Supply an exact release version');
    if (action === 'rollback' && !selection.previous) throw new Error('No previous release');
    phase = 'checking';
    let switched = false;
    try {
      if (action === 'plan') return { ...status(), desired: version, components: 'bot, Hive Mind CLIs, manager and private dependencies on controller restart', ...(await inspect(selection.root)) };
      if (action === 'verify') {
        await check(selection.root, selection.version, args);
        if (!healthy(child)) throw new Error('Controller unhealthy');
        return { ...status(), ...(await inspect(selection.root)) };
      }
      phase = 'staging';
      const candidate = action === 'apply' ? { root: await install(dir, version), version } : selection.previous;
      phase = 'preflight';
      await check(candidate.root, candidate.version, args);
      if (!healthy(child)) throw new Error('Controller unhealthy');
      phase = 'draining';
      await stop(true);
      switched = true;
      phase = 'activating';
      await start(candidate);
      phase = 'verifying';
      await check(candidate.root, candidate.version, args);
      if (!healthy(child)) throw new Error('Lost controller health after activation');
      await save({ ...candidate, previous: { root: selection.root, version: selection.version } });
      error = null;
      diagnosis = null;
    } catch (e) {
      diagnosis = diagnoseFailure('Controller ' + phase, e);
      error = diagnosis.message;
      if (switched && !closing) {
        phase = 'restoring';
        try {
          await stop();
          await start(selection);
          diagnosis.restored = selection.version;
        } catch (rollbackError) {
          diagnosis.secondary.push(diagnoseFailure('Controller rollback', rollbackError));
          error += ' Rollback failed. Inspect the supervisor log before retrying.';
        }
      }
      throw new Error(error, { cause: e });
    } finally {
      phase = healthy(child) ? 'idle' : 'offline';
    }
    return status();
  }
  return {
    operate,
    status,
    async boot() {
      selection = await read(journal).catch(e => {
        if (e.code !== 'ENOENT') throw e;
        return null;
      });
      if (!selection) await save({ root: base, version: (await read(join(base, 'package.json'))).version });
      try {
        await start(selection);
        phase = 'idle';
      } catch (e) {
        if (!selection.previous) throw e;
        await restore();
      }
    },
    async shutdown() {
      closing = true;
      await stop();
    },
    async watch() {
      if (!closing && (phase === 'idle' || phase === 'offline') && !healthy(child))
        await restore().catch(() => {
          phase = 'offline';
        });
    },
  };
}
