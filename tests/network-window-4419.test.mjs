// @hive-mind-test-suite default,pr-essential
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNetworkRetryWindow } from '../src/lib/network/retry-window.mjs';
import { retryNetwork } from '../src/lib/network/retry.mjs';
import { retryGitHubOperation, wrapRunnerWithTransientRetry } from '../src/lib/github/operation-retry.mjs';
import { installTelegramRateLimitTracker, TelegramRateLimitTracker } from '../src/lib/telegram/rate-limit.mjs';
import { useWithRetry } from '../src/lib/runtime/modules/use-with-retry.mjs';
import { classifyRetryableError, createTransientRetryBudget } from '../src/lib/agents/tools/runtime/retry.mjs';
import { buildDockerIsolationStartArgs } from '../src/lib/docker/isolation/index.mjs';

const quiet = () => {};
const env = { HIVE_MIND_NETWORK_RETRY_BUDGET_MS: '12345', HIVE_MIND_NETWORK_RETRY_MAX_DELAY_MS: '900', HIVE_MIND_NETWORK_DEBUG: '1' };
test('the network window is configurable in Docker tasks and respects shorter deadlines', async t => {
  const args = await buildDockerIsolationStartArgs('solve', [], { tool: 'agent', sessionId: 'network-test', env, homeDir: '/synthetic/home', existsSync: () => true });
  for (const [key, value] of Object.entries(env)) assert.ok(args.includes(key + '=' + value));
  const saved = { ...process.env };
  t.after(() => {
    for (const key of [...Object.keys(env), 'HIVE_MIND_DEADLINE_AT_MS']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  Object.assign(process.env, env);
  const window = createNetworkRetryWindow({ now: () => 0 });
  assert.equal(window.remaining(), 12345);
  assert.equal(window.next(5), 900);
  process.env.HIVE_MIND_DEADLINE_AT_MS = '800';
  assert.equal(createNetworkRetryWindow({ now: () => 0 }).next(1), null);
  delete process.env.HIVE_MIND_DEADLINE_AT_MS;
  process.env.HIVE_MIND_NETWORK_RETRY_BUDGET_MS = '0';
  const reset = new Error('ECONNRESET');
  let calls = 0;
  const fail = () => {
    calls++;
    throw reset;
  };
  await assert.rejects(retryNetwork(fail, { sleepImpl: quiet }), err => err === reset);
  await assert.rejects(retryGitHubOperation(fail, { log: quiet, sleep: quiet }), err => err === reset);
  assert.equal(calls, 2);
  assert.equal(createTransientRetryBudget().evaluate(classifyRetryableError('ECONNRESET')).allowed, false);
});

test('Git runner, Telegram reads and package downloads outlast short attempt limits', async () => {
  let calls = 0;
  const recover = async () => {
    if (++calls < 6) throw new Error("Failed to install module globally into '/tmp/example'.", { cause: new Error('EAI_AGAIN') });
    return 'ok';
  };
  const git = wrapRunnerWithTransientRetry(recover, { sleep: quiet, log: quiet });
  assert.equal(await git('git', ['fetch', 'origin']), 'ok');
  calls = 0;
  assert.equal(await useWithRetry(recover, 'example', { sleep: quiet, log: quiet }), 'ok');
  calls = 0;
  const telegram = installTelegramRateLimitTracker({ callApi: recover }, { sleep: quiet, tracker: new TelegramRateLimitTracker() });
  assert.equal(await telegram.callApi('getUpdates'), 'ok');
  const budget = createTransientRetryBudget({ now: () => 0 });
  assert.equal(budget.evaluate(classifyRetryableError('socket hang up')).budgetMs, 86400000);
  assert.equal(budget.evaluate(classifyRetryableError('overloaded_error')).budgetMs, 43200000);
});

test('cancelled Git backoff never starts a second request', async () => {
  const controller = new AbortController();
  let calls = 0;
  const run = wrapRunnerWithTransientRetry(
    () => {
      calls++;
      throw new Error('early EOF');
    },
    { log: () => controller.abort() }
  );
  await assert.rejects(run('git', ['fetch', 'origin'], { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('CLI connection probes retry both command failure shapes and recheck admission on each attempt', async () => {
  const { createRouterConnectionRunner } = await import('../src/lib/router/command-stream.mjs');
  const attempts = [];
  let generation = 0;
  let interrupted = true;
  const refusal = Object.assign(new Error('authentication refused'), { routerAuthViolation: true });
  const $ =
    ({ env }) =>
    async () => {
      attempts.push(env.generation);
      if (!interrupted) throw refusal;
      if (attempts.length === 1) return { code: 1, stderr: 'ECONNRESET' };
      if (attempts.length === 2) throw new Error('gnutls_handshake() failed: The TLS connection was non-properly terminated.');
      return { code: 0, stdout: 'Hi' };
    };
  const delays = [];
  const run = createRouterConnectionRunner({ $, tool: 'claude', env: () => ({ generation: ++generation }), sleep: ms => delays.push(ms) });
  assert.equal((await run`claude -p hi`).code, 0);
  assert.deepEqual(attempts, [1, 2, 3]);
  assert.deepEqual(delays, [2000, 4000]);
  interrupted = false;
  await assert.rejects(run`claude -p hi`, error => error === refusal);
  assert.equal(attempts.length, 4);
  const failure = { code: 1, stderr: 'Connection refused' };
  const stop = createRouterConnectionRunner({ $: () => () => failure, tool: 'claude', env: () => ({}), networkRetryBudgetMs: 0, sleep: assert.fail });
  assert.equal(await stop`claude -p hi`, failure);
});

test('npm setup scripts wait for transport recovery and respect explicit limits', async () => {
  const { installWithRetry: npm } = await import('../scripts/npm-install-with-retry.mjs');
  const { installWithRetry: preinstall } = await import('../scripts/preinstall-use-m-packages.mjs');
  for (const install of [npm, preinstall]) {
    let calls = 0;
    const runner = async () => {
      if (++calls === 7) return { code: 0 };
      const failure = { code: 1, stderr: 'npm error code ECONNRESET' };
      if (install === preinstall) throw failure;
      return failure;
    };
    const options = { args: ['ci'], packageName: 'example', alias: 'example-v-latest', runner, sleeper: quiet };
    assert.equal((await install(options)).ok, true);
    assert.equal(calls, 7);
    calls = 0;
    assert.equal((await install({ ...options, attempts: 2 })).attempt, 2);
    calls = 0;
    assert.equal((await install({ ...options, networkRetryBudgetMs: 0 })).attempt, 1);
  }
});

test('Telegram startup does not restart an exhausted network retry window', async () => {
  const { launchBotWithRetry } = await import('../src/lib/telegram/bot-launcher.mjs');
  const reset = new Error('ECONNRESET');
  let calls = 0;
  const bot = {
    telegram: { deleteWebhook: quiet },
    launch() {
      if (++calls === 1) throw reset;
    },
  };
  await assert.rejects(launchBotWithRetry(bot, {}, { networkRetryBudgetMs: 0, baseDelayMs: 1 }), error => error === reset);
  assert.equal(calls, 1);
});

test('a caller deadline during HTTP backoff preserves the transport cause', async () => {
  const controller = new AbortController();
  const failure = new Error('getaddrinfo EAI_AGAIN');
  const fail = async () => {
    throw failure;
  };
  const expire = () => controller.abort(new globalThis.DOMException('deadline', 'TimeoutError'));
  await assert.rejects(retryNetwork(fail, { log: expire, signal: controller.signal }), error => error === failure);
});

test('HTTP errors reported by CLIs retain their short response retry policy', async () => {
  const error = Object.assign(new Error('CLI failed'), { stdout: 'Failed to get usage: HTTP status 503' });
  let calls = 0;
  const fail = async () => {
    calls++;
    throw error;
  };
  await assert.rejects(retryNetwork(fail, { log: quiet, sleepImpl: quiet }), caught => caught === error);
  assert.equal(calls, 3);
});
