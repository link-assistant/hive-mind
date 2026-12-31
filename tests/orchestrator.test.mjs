/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandParser } from '../src/x-bot/lib/commands.mjs';
import { serve } from '../src/orchestrator/lib/server.mjs';
import { clientFor, hiveDispatcher } from '../src/orchestrator/lib/client.mjs';
import { routing, normalizeRouting } from '../src/orchestrator/lib/options.mjs';
import { telegramRouting, queueView } from '../src/orchestrator/lib/telegram.mjs';
import { localClient, sidecarPlan } from '../src/orchestrator/lib/sidecar.mjs';
import { applySolveToolAlias } from '../src/lib/telegram/solve/command.mjs';
import { spawnAutoResolveSolve } from '../src/lib/telegram/merge/command.mjs';
import { getLinoYargsFactory } from '../src/lib/cli/arguments.mjs';
import { createYargsConfig } from '../src/lib/telegram/config.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';

const repo = 'https://github.com/example/project';
const issue = n => `${repo}/issues/${n}`;
async function fixture(t, options = {}) {
  const service = await serve({ port: 0, queueOptions: { autoStart: false }, ...options });
  t.after(service.close);
  return { ...service, client: clientFor(service.address, options.token) };
}

test('solve CLI submits one LINO task, keeping options and stripping routing before execution', { timeout: 15000 }, async t => {
  const token = randomUUID();
  const { address, queue, client } = await fixture(t, { token });
  const argv = ['--tool', 'codex', issue(1), '--log-dir', 'keep the spaces'];
  const { stdout } = await promisify(execFile)(process.execPath, ['src/cli/solve.mjs', '--use-orchestrator', address, ...argv], { env: { ...process.env, HIVE_ORCHESTRATOR_TOKEN: token } });
  assert.match(stdout, /Accepted solve/);
  assert.deepEqual(queue.queues.codex[0].args, argv);
  const { pending } = await clientFor(`${address}/api/v0`, token).snapshot();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].url, issue(1));
  assert.equal((await client.task(pending[0].id)).status, 'queued');
  assert.equal(pending[0].args, undefined);
  await assert.rejects(clientFor(address, 'wrong').snapshot(), { status: 401 });
  await assert.rejects(client.enqueue('solve', { args: argv }), { status: 409 });
  await assert.rejects(client.enqueue('solve', { args: ['bad'] }), { status: 400 });
  await assert.rejects(client.enqueue('solve', { issueUrl: issue(3), tool: 'unknown' }), { status: 400 });
  await assert.rejects(client.task('unknown'), { status: 404 });
  await assert.rejects(serve({ hostname: '0.0.0.0' }), /TOKEN/);
});

test('one tool can be throttled while another starts and its exit remains observable', { timeout: 8000 }, async t => {
  const started = Promise.withResolvers();
  const done = Promise.withResolvers();
  const { client, queue } = await fixture(t, {
    execute: async item => {
      started.resolve(item);
      await done.promise;
      item.exitCode = 1;
      return { success: false, error: 'test exit' };
    },
  });
  queue.canStartCommand = async ({ tool }) => ({ canStart: tool !== 'claude', reason: 'limited' });
  await client.enqueue('solve', { issueUrl: issue(2), tool: 'claude' });
  const second = await client.enqueue('solve', { args: [issue(3), '--tool=agent', '--use-orchestrator', 'other:80'] });
  queue.ensureConsumerRunning();
  const item = await started.promise;
  assert.equal(item.id, second.id);
  assert.deepEqual(item.args, [issue(3), '--tool=agent']);
  const state = await client.snapshot();
  assert.equal(state.processingCount, 1);
  assert.equal(state.pending[0].tool, 'claude');
  done.resolve();
  await tick();
  assert.equal((await client.task(item.id)).exitCode, 1);
});

test('concurrent POSTs choose the shortest healthy queue and balancers expose the combined load', { timeout: 10000 }, async t => {
  const a = await fixture(t);
  const b = await fixture(t);
  const { client } = await fixture(t, { upstreams: [a.address, b.address] });
  const results = await Promise.all([4, 5, 6, 7].map(n => client.enqueue('solve', { issueUrl: issue(n) })));
  assert.equal(a.queue.queue.length, 2);
  assert.equal(b.queue.queue.length, 2);
  assert.equal((await client.snapshot()).queued, 4);
  assert.equal((await client.task(results[2].id)).url, issue(6));
  a.close();
  await client.enqueue('solve', { issueUrl: issue(8) });
  assert.equal(b.queue.queue.length, 3);
  b.close();
  await assert.rejects(client.enqueue('solve', { issueUrl: issue(9) }), { status: 503 });
});

test('only Hive is exempt while fix and task share the solve queue and prevent idle shutdown', { timeout: 8000 }, async t => {
  const workers = [];
  const { client, server, queue } = await fixture(t, {
    idleSeconds: 1,
    launch: job => {
      const worker = new EventEmitter();
      workers.push({ job, worker });
      return worker;
    },
  });
  const hive = await client.enqueue('hive', { args: [repo, '--max-issues', '4', '--once'] });
  await client.enqueue('hive', { args: [repo], mode: 'bulk' });
  await client.enqueue('hive', { args: [repo], mode: 'cli' });
  await client.enqueue('solve', { args: [issue(1), '--tool', 'codex'] });
  await client.enqueue('fix', { args: [repo, '--ci-cd', '--tool', 'codex'] });
  await client.enqueue('task', { args: [issue(2), '--split', '--tool', 'codex'] });
  assert.deepEqual(
    queue.getToolQueue('codex').map(item => item.command),
    ['solve', 'fix', 'task']
  );
  for (const item of queue.queue) queue.cancel(item.id);
  assert.deepEqual(
    workers.map(({ job }) => job.mode),
    ['paced', 'bulk', 'cli']
  );
  assert.deepEqual(workers[0].job.args, [repo, '--max-issues', '4', '--once']);
  await sleep(1200);
  assert.equal((await client.snapshot()).operational.length, 3);
  for (const { worker } of workers) worker.emit('exit', 0);
  assert.equal((await client.task(hive.id)).status, 'completed');
  assert.equal((await client.snapshot()).operational.length, 0);
  await once(server, 'close');
});

test('paced Hive permits one pending task, honors exit codes, bulk submits without waiting', async () => {
  const calls = [];
  const next = Promise.withResolvers();
  const enqueue = async (endpoint, command, args) => {
    calls.push({ endpoint, command, args });
    return { task: { status: 'queued' }, client: { task: () => next.promise } };
  };
  const dispatch = hiveDispatcher('local', false, enqueue, tick);
  const results = [dispatch([issue(1)]), dispatch([issue(2)])];
  await tick();
  assert.equal(calls.length, 1);
  next.resolve({ status: 'failed', exitCode: 75 });
  assert.deepEqual(await Promise.all(results), [75, 75]);
  assert.equal(calls.length, 2);
  const bulk = hiveDispatcher('local', true, enqueue);
  assert.equal(await bulk([issue(3)]), 0);
  assert.equal(calls.length, 3);
});

test('Telegram routing keeps local execution opt-in, locks configured hosts and covers aliases, fix and Hive', async () => {
  const calls = [];
  const send = async (...args) => {
    calls.push(args);
    return { task: { id: 'test' } };
  };
  const reply = () => {};
  const defaults = telegramRouting({}, send);
  assert.equal(await defaults.delegate('solve', [issue(1)], reply), null);
  const args = normalizeRouting(['--use-orchestrator', issue(1)]);
  await defaults.delegate('solve', applySolveToolAlias(args, 'codex'), reply);
  assert.deepEqual(calls[0].slice(0, 3), ['local', 'solve', [issue(1), '--tool', 'codex']]);
  assert.equal((await defaults.delegate('solve', [issue(1), '--use-orchestrator=other:9000'], reply)).started, false);
  const config = createYargsConfig(getLinoYargsFactory()(['--use-orchestrator', 'worker:9000'])).parseSync();
  const secondary = telegramRouting(config, send);
  assert.ok(secondary.remoteOnly);
  await secondary.delegate('fix', [repo, '--ci-cd'], reply);
  await secondary.delegate('hive', [repo, '--orchestrator-mode', 'bulk', '--use-orchestrator=other:80'], reply);
  assert.deepEqual(calls[1].slice(0, 3), ['worker:9000', 'fix', [repo, '--ci-cd']]);
  assert.deepEqual(calls[2].slice(0, 4), ['worker:9000', 'hive', [repo], 'bulk']);
  assert.equal(routing([issue(1), '--use-orchestrator']).endpoint, 'local');
});

test('merge auto-resolution queues solve --auto-merge and never falls back to Screen after rejection', async t => {
  assert.equal((await spawnAutoResolveSolve({ url: repo + '/pull/42' }, false, { enqueue: async () => ({}) })).success, false);
  const { address, queue } = await fixture(t);
  const target = { url: `${repo}/pull/42` };
  const bot = telegramRouting({ useOrchestrator: address });
  const result = await spawnAutoResolveSolve(target, false, bot);
  assert.equal(result.success, true);
  assert.deepEqual(queue.queue[0].args, [target.url, '--auto-merge']);
  assert.equal(result.sessionName, queue.queue[0].id);
  assert.equal((await spawnAutoResolveSolve(target, false, bot)).success, false);
  const local = telegramRouting({}, async endpoint => ({ task: { id: endpoint } }));
  assert.equal((await spawnAutoResolveSolve(target, false, local, true)).sessionName, 'local');
});

test('queue and limits combine live queues without copying them into bot state', async t => {
  const { client } = await fixture(t);
  const local = new SolveQueue({ autoStart: false });
  local.getExternalProcessingSnapshot = async () => ({ byTool: {}, items: [], paused: [] });
  local.enqueue({ url: issue(1), tool: 'codex' });
  await client.enqueue('solve', { issueUrl: issue(2), tool: 'codex' });
  const snapshot = await client.snapshot();
  const merged = queueView(local, snapshot);
  assert.match(await merged.formatStatus(), /codex .*pending: 2/);
  assert.match(await merged.formatDetailedStatus(), /issues\/2/);
  const secondary = queueView(local, snapshot, true);
  assert.doesNotMatch(await secondary.formatDetailedStatus(), /issues\/1/);
  assert.equal(local.queue.length, 1);
  assert.equal(secondary.queue.length, 1);
});

test('a refused local readiness probe immediately reports the missing sidecar', async t => {
  const home = await mkdtemp(join(tmpdir(), 'orchestrator-probe-'));
  const original = process.env.HOME;
  t.after(async () => {
    if (original === undefined) delete process.env.HOME;
    else process.env.HOME = original;
    await rm(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  await mkdir(join(home, '.hive-mind'));
  await writeFile(join(home, '.hive-mind', 'orchestrator.token'), randomUUID());
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    assert.equal(++calls, 1, 'a retry would delay starting the sidecar');
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  });
  assert.equal(await localClient(false), null);
  assert.equal(calls, 1);
});

test('sidecars share only the root network, scope credentials and separate the Telegram mount', async () => {
  const options = { token: randomUUID(), container: true, homeDir: '/home/box', resolveMounts: async ({ mounts }) => mounts, exists: () => true, env: { GITLAB_TOKEN: randomUUID(), BITBUCKET_EMAIL: 'test@example.invalid', BITBUCKET_API_TOKEN: randomUUID(), HIVE_MIND_IMAGE_VARIANT: 'dind', HIVE_MIND_NETWORK_RETRY_BUDGET_MS: '10000', HIVE_ORCHESTRATOR_IMAGE: 'test', TELEGRAM_BOT_TOKEN: randomUUID(), HIVE_MIND_CONFIGURATION_FILE: '/private/config' } };
  const bot = await sidecarPlan({ ...options, telegram: true, address: '127.0.0.1:8080' });
  assert.ok(bot.args.includes('host'));
  assert.ok(bot.args.includes('HIVE_MIND_NETWORK_RETRY_BUDGET_MS'));
  assert.ok(bot.args.includes('--use-orchestrator'));
  assert.match(bot.args.join(' '), /telegram-sidecar,target=\/home\/box\/.hive-mind/);
  assert.ok(!bot.args.includes(options.token));
  const service = await sidecarPlan({ ...options, env: { ...options.env, HIVE_MIND_IMAGE_VARIANT: 'plain' } });
  assert.ok(service.args.some(arg => arg.startsWith('container:')));
  assert.ok(service.args.includes('--idle-seconds'));
  assert.ok(!service.args.includes('TELEGRAM_BOT_TOKEN'));
  assert.ok(!service.args.includes('HIVE_MIND_CONFIGURATION_FILE'));
  for (const child of [bot, service]) {
    for (const name of ['GITLAB_TOKEN', 'BITBUCKET_EMAIL', 'BITBUCKET_API_TOKEN']) {
      assert.ok(child.args.includes(name));
      assert.ok(!child.args.join(' ').includes(options.env[name]));
    }
  }
});

test('a remote dependency releases on foreground completion, including a no-change outcome', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers();
  const { client, queue } = await fixture(t, {
    execute: async item => {
      item.exitCode = 5;
      item.sessionOutcome = { exitCode: 5, noChanges: true };
      started.resolve();
      return { success: true, sessionId: item.id };
    },
  });
  const first = await client.enqueue('solve', { issueUrl: issue(10) });
  const dependent = await client.enqueue('solve', { issueUrl: issue(11), tool: 'agent', dependency: { ids: [first.id], mode: 'success' } });
  assert.equal(dependent.status, 'waiting');
  const view = queueView(new SolveQueue({ autoStart: false }), await client.snapshot(), true);
  assert.equal(view.findItemBySession(first.id)?.url, issue(10));
  queue.canStartCommand = async ({ tool }) => ({ canStart: tool !== 'agent', reason: 'limited' });
  queue.ensureConsumerRunning();
  await started.promise;
  await tick();
  assert.equal(queue.dependencies.size, 0);
  assert.equal(queue.queues.agent[0].id, dependent.id);
  assert.equal((await client.task(first.id)).exitCode, 5);
});

test('a secondary bot reads rendered limits from its API and does not expose raw provider fields', async t => {
  const { client, address } = await fixture(t, { readLimits: async () => ({ privateMarker: 'do-not-export' }) });
  await client.enqueue('solve', { issueUrl: issue(12), tool: 'codex' });
  const message = await telegramRouting({ useOrchestrator: address }).limits('en', { tool: 'codex', detailed: true });
  assert.match(message, /codex .*pending: 1/);
  assert.doesNotMatch(message, /do-not-export|claude|antigravity|Disk space/i);
  assert.doesNotMatch(await client.limits('en'), /codex/i);
  assert.match(await client.limits('en', { detailed: true }), /antigravity/i);
  await assert.rejects(client.limits('en', { tool: 'invalid' }), { status: 400 });
});

test('loopback rejects browser submissions and malformed payloads', async t => {
  const { address, client, queue } = await fixture(t);
  const response = await fetch('http://' + address + '/api/latest/solve/enqueue', { method: 'POST', headers: { Origin: 'https://example.com', 'Content-Type': 'application/json' }, body: JSON.stringify({ issueUrl: issue(1) }) });
  assert.equal(response.status, 403);
  await assert.rejects(client.enqueue('solve', { issueUrl: issue(3), tool: ['agent'] }), { status: 400 });
  assert.equal(queue.queue.length, 0);
  assert.equal(routing(['--use-orchestrator', 'https://worker', issue(1)]).endpoint, 'https://worker');
});

test('manager can switch root roles and a custom startup command still takes precedence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hive-root-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'bot.env');
  const preview = async (...extra) => (await promisify(execFile)('bash', ['src/hive-manager/cli.sh', 'deploy', '--local', '--variant', 'dind', '--env-file', path, '--dry-run', 'apply', ...extra], { env: { ...process.env, HOME: dir } })).stdout;
  await writeFile(path, '');
  assert.match(await preview(), /Startup executable: hive-telegram-bot/);
  await writeFile(path, 'HIVE_MIND_MASTER=orchestrator\n');
  assert.match(await preview(), /Startup executable: orchestrator/);
  assert.match(await preview('--', 'sleep', 'infinity'), /Startup executable: sleep/);
});

test('API master forwards an explicit Codex deployment default to workers unless the user chooses a model', { timeout: 8000 }, async t => {
  const previous = process.env.HIVE_MIND_DEFAULT_MODEL;
  t.after(() => {
    if (previous === undefined) delete process.env.HIVE_MIND_DEFAULT_MODEL;
    else process.env.HIVE_MIND_DEFAULT_MODEL = previous;
  });
  const worker = await fixture(t);
  const { client } = await fixture(t, { upstreams: [worker.address] });
  process.env.HIVE_MIND_DEFAULT_MODEL = 'glm';
  await client.enqueue('solve', { issueUrl: issue(1), tool: 'codex' });
  await client.enqueue('solve', { args: [issue(2), '--tool=codex', '--worker-model=sol'] });
  await client.enqueue('solve', { issueUrl: issue(3), tool: 'claude' });
  assert.deepEqual(worker.queue.queues.codex[0].args, [issue(1), '--tool', 'codex', '--model', 'glm']);
  assert.deepEqual(worker.queue.queues.codex[1].args, [issue(2), '--tool=codex', '--worker-model=sol']);
  assert.deepEqual(worker.queue.queues.claude[0].args, [issue(3), '--tool', 'claude']);
});

test('X requests reach the orchestrator and queue independently per host', { timeout: 8000 }, async t => {
  const { client } = await fixture(t);
  const parse = commandParser({ X_BOT_USERNAME: 'robot' });
  const urls = [issue(1), 'https://gitlab.com/example/project/-/issues/1', 'https://bitbucket.org/example/project/pull-requests/1'];
  for (const url of urls) {
    const issueUrl = parse({ author_id: '42', text: '@robot solve ' + url });
    await client.enqueue('solve', { issueUrl, tool: 'codex' });
  }
  assert.deepEqual(
    (await client.snapshot()).pending.map(item => item.url),
    urls
  );
});

test('a failed Hive spawn is terminal even without exit and cannot be overwritten by a stale exit', async t => {
  const child = new EventEmitter();
  const { client } = await fixture(t, { launch: () => child });
  const job = await client.enqueue('hive', { args: [repo], mode: 'cli' });
  const lines = [];
  t.mock.method(console, 'error', (...args) => lines.push(args));
  child.emit('error', Object.assign(Error('private'), { code: 'ENOENT' }));
  assert.equal((await client.task(job.id)).status, 'failed');
  assert.equal((await client.snapshot()).operational.length, 0);
  child.emit('exit', 0);
  assert.equal((await client.task(job.id)).status, 'failed');
  assert.doesNotMatch(JSON.stringify(lines), /private/);
});

test('orchestrator rejects invalid idle duration before binding', async () => {
  await assert.rejects(promisify(execFile)(process.execPath, ['src/cli/orchestrator.mjs', '--idle-seconds=-1']), /Invalid API port or idle duration/);
});

test('foreground workers preserve signals and apply the solve no-changes code only to solve', async () => {
  const { runSolve } = await import('../src/orchestrator/lib/workers.mjs');
  for (const [command, code, signal, success] of [
    ['solve', null, 'SIGKILL', false],
    ['solve', 5, null, true],
    ['task', 5, null, false],
    ['fix', 0, null, true],
  ]) {
    const item = { command, id: 'worker', args: [], url: issue(1) };
    const result = await runSolve(item, undefined, () => {
      const child = new EventEmitter();
      globalThis.queueMicrotask(() => child.emit('exit', code, signal));
      return child;
    });
    assert.equal(result.success, success);
    assert.equal(item.sessionOutcome.signal, signal);
    assert.equal(item.sessionOutcome.failed, !success);
    assert.equal(item.exitCode, code);
  }
});
