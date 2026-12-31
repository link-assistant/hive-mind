// Only the supervisor owns the selected release. A client disconnecting during
// staging or cutover must never abandon the controller halfway through.
import { runningTools, releaseInventory } from './controller-inventory.mjs';
import { fork, execFile } from 'node:child_process';
import { access, constants, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import semver from 'semver';
import { diagnoseFailure } from '../../lib/runtime/errors/diagnosis.mjs';
import { helperPins, stageHelpers, verifyHelpers, readiness } from './controller-components.mjs';

const exec = promisify(execFile);
const pkg = '@link-assistant/hive-mind';
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const script = root => join(root, 'src/cli/telegram-bot.mjs');
const envFor = (root, helpers = {}) => ({ ...process.env, PATH: [...(Object.keys(helpers).length ? [join(root, '.hive-helpers/bin')] : []), join(root, 'node_modules/.bin'), join(root, '../../.bin'), process.env.PATH].join(':') });
const probe = { timeout: 30000, maxBuffer: 65536 };
const healthy = child => child?.health && child.health.monitoring && child.health.dispatch && Number.isSafeInteger(child.health.lastPoll) && child.health.lastPoll <= Date.now() && Date.now() - child.health.lastPoll < 90000 && Date.now() - child.updated < 15000;

export function matchesVersion(reported, expected) {
  return reported === expected || (typeof reported === 'string' && reported.startsWith(expected + '.') && /^[a-f0-9]{7,40}$/.test(reported.slice(expected.length + 1)));
}

export async function stage(dir, version, helpers = {}) {
  const prefix = await mkdtemp(join(dir, 'release-'));
  await exec('npm', ['install', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund', pkg + '@' + version], { timeout: 300000 });
  const root = join(prefix, 'node_modules', pkg);
  await stageHelpers(root, helpers);
  return root;
}

function configurationFailure(failure) {
  // execFile errors also contain the full command and absolute paths.
  const detail = failure.stderr?.split('\n').find(line => line.startsWith('Configuration preflight failed. '));
  return new Error(detail || 'Configuration preflight unavailable. Run hive-manager audit-config.', { cause: { code: failure.code, signal: failure.signal } });
}

async function checkConfig(release, boot = false) {
  const env = envFor(release.root, release.helpers);
  try {
    await exec(process.execPath, [join(import.meta.dirname, '../../lib/agents/config/startup.mjs'), boot ? '--before-boot' : '--preflight', join(release.root, 'src/lib/agents/config/audit.mjs')], { ...probe, env });
  } catch (failure) {
    throw configurationFailure(failure);
  }
}

async function checkPackage(root, version, args, helpers = {}) {
  const meta = await read(join(root, 'package.json'));
  const contract = await read(join(root, 'src/hive-manager/maintenance/controller.json'));
  if (meta.name !== pkg || (version && meta.version !== version) || !semver.satisfies(process.version, meta.engines.node) || contract.protocol !== 1 || contract.state !== 1) throw new Error('Incompatible release or state schema');
  const env = envFor(root, helpers);
  await verifyHelpers(root, helpers, env);
  await access(script(root), constants.X_OK);
  const result = await exec(script(root), ['--version'], { ...probe, env });
  if (!matchesVersion(result.stdout.trim(), meta.version)) throw new Error('Bot version mismatch');
  await exec(process.execPath, [script(root), ...args, '--dry-run'], { ...probe, env });
  const report = await readiness(env);
  if (report.failures.length) throw new Error('Controller readiness failed for ' + report.failures.join(', '));
  return meta.version;
}

export async function checkRelease(root, version, args, helpers = {}) {
  const actual = await checkPackage(root, version, args, helpers);
  await checkConfig({ root, helpers });
  return actual;
}

export async function inventory(root, base = root, desired, helpers = {}, requested = helpers) {
  const env = envFor(root, helpers);
  const report = await readiness(env, { full: true, helpers: requested });
  return { ...report, ...(await runningTools(report.tools, { path: env.PATH })), ...(await releaseInventory(root, base, desired)) };
}

export function createController({ dir, base, args = [], install = stage, check = checkPackage, preflight = checkConfig, now = Date.now, launch = fork, inspect = inventory, deadline = 120000 }) {
  const journal = join(dir, 'selected.json');
  let selection,
    child,
    phase = 'boot',
    error = null,
    diagnosis = null,
    closing = false;
  let retryAt = 0;
  const offline = cause => {
    phase = 'offline';
    diagnosis = diagnoseFailure('Controller recovery', cause);
    error = diagnosis.message;
    retryAt = now() + 60000;
  };
  const verify = async release => {
    await check(release.root, release.version, args, release.helpers);
    await preflight(release);
  };
  const status = () => ({ phase, error, diagnosis, supervisor: process.pid, selected: selection?.version, helpers: selection?.helpers || {}, rollback: selection?.previous?.version, controller: child?.pid, running: child?.health, healthy: Boolean(healthy(child)) });
  const save = async next => {
    await writeFile(journal + '.tmp', JSON.stringify(next), { mode: 0o600, flush: true });
    await rename(journal + '.tmp', journal);
    selection = next;
  };
  const wait = (worker, ready, handover = false) =>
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
      const exit = (exitCode, signal) => {
        if (ready || (handover && exitCode !== 0)) {
          finish(Object.assign(new Error(ready ? 'Controller exited during startup' : 'Controller exited before a clean handover'), { exitCode, signal }));
        } else finish();
      };
      const message = m => {
        if (m?.type === 'busy') finish(m.reason ? 'Controller retained ownership. ' + m.reason : 'Controller busy. Retry after dispatch or monitoring settles.');
        else if (ready && healthy(worker)) finish();
      };
      worker.on('message', message).once('exit', exit).once('error', failed);
    });
  async function start(release) {
    if (child || closing) throw new Error('Cannot overlap controllers');
    const worker = launch(script(release.root), args, { env: { ...envFor(release.root, release.helpers), HIVE_CONTROLLER_PROTOCOL: '1' }, execArgv: [] });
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
      if (phase === 'idle' && !closing) void restore().catch(offline);
    });
    await wait(worker, true);
  }
  async function stop(handover = false) {
    if (!child) return;
    const worker = child;
    if (handover && !worker.connected) throw new Error('Controller disconnected');
    const exited = wait(worker, false, handover);
    if (handover && worker.connected)
      worker.send('handover', err => {
        if (err && child === worker) worker.emit('error', err);
      });
    else worker.kill('SIGTERM');
    await exited;
  }
  async function restore(release = selection.previous || selection) {
    phase = 'restoring';
    error = 'Controller lost. Restoring last known working release.';
    await preflight(release, !child);
    await stop();
    await start(release);
    if (release !== selection) await save({ root: release.root, version: release.version, helpers: release.helpers });
    retryAt = 0;
    error = null;
    diagnosis = null;
    phase = 'idle';
  }
  async function operate(action, version, spec) {
    if (spec && !['apply', 'plan'].includes(action)) throw new Error('Unexpected helper selection');
    const helpers = helperPins(spec);
    if (action === 'status') return status();
    if (phase !== 'idle' || closing) throw new Error('Update busy or controller offline');
    if (!['verify', 'plan', 'apply', 'rollback'].includes(action)) throw new Error('Unknown operation');
    if (['apply', 'plan'].includes(action) && (!version || semver.valid(version) !== version)) throw new Error('Supply an exact release version');
    if (action === 'rollback' && !selection.previous) throw new Error('No previous release');
    phase = 'checking';
    let switched = false;
    try {
      if (action === 'plan') return { ...status(), desired: version, desiredHelpers: helpers, components: 'bot, controller CLIs, private dependencies and selected private helpers on controller restart', ...(await inspect(selection.root, base, version, selection.helpers, helpers)) };
      if (action === 'verify') {
        await verify(selection);
        if (!healthy(child)) throw new Error('Controller unhealthy');
        return { ...status(), ...(await inspect(selection.root, base, version, selection.helpers)) };
      }
      phase = 'staging';
      const candidate = action === 'apply' ? { root: await install(dir, version, helpers), version, helpers } : selection.previous;
      phase = 'preflight';
      await verify(candidate);
      if (!healthy(child)) throw new Error('Controller unhealthy');
      phase = 'draining';
      await stop(true);
      switched = true;
      phase = 'activating';
      await start(candidate);
      phase = 'verifying';
      await verify(candidate);
      if (!healthy(child)) throw new Error('Lost controller health after activation');
      await save({ ...candidate, previous: { root: selection.root, version: selection.version, helpers: selection.helpers } });
      error = null;
      diagnosis = null;
    } catch (e) {
      diagnosis = diagnoseFailure('Controller ' + phase, e);
      error = diagnosis.message;
      // A failed drain can leave the selected release without a poll owner.
      // A busy or disconnected worker that is still alive retains ownership.
      if (!closing && (switched || (phase === 'draining' && !child))) {
        phase = 'restoring';
        try {
          await preflight(selection, !child);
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
        await preflight(selection, true);
      } catch (e) {
        offline(e);
        return;
      }
      try {
        await start(selection);
        phase = 'idle';
      } catch (e) {
        if (!selection.previous) offline(e);
        else await restore().catch(offline);
      }
    },
    async shutdown() {
      closing = true;
      await stop();
    },
    async watch() {
      if (!closing && (phase === 'idle' || phase === 'offline') && !healthy(child) && now() >= retryAt) await restore(phase === 'offline' ? selection : undefined).catch(offline);
    },
  };
}
