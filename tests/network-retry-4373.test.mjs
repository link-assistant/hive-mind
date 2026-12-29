// @hive-mind-test-suite default
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchWithRetry, fetchJsonWithRetry, retryNetwork } from '../src/lib/network/retry.mjs';
import { installTelegramRateLimitTracker, TelegramRateLimitTracker } from '../src/lib/telegram/rate-limit.mjs';
import { ensureUseM, USE_M_BOOTSTRAP_URL, USE_M_BOOTSTRAP_FALLBACK_URL } from '../src/lib/runtime/modules/use-m-bootstrap.mjs';

const { Response } = globalThis;
const reset = () => new TypeError('fetch failed', { cause: Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' }) });
const url = 'https://example.invalid/private';
const noWait = async () => {};

test('standalone bootstrap retries TLS resets, shares one load, then switches mirrors', async t => {
  const prior = globalThis.use;
  delete globalThis.use;
  t.after(() => {
    if (prior === undefined) delete globalThis.use;
    else globalThis.use = prior;
  });
  const calls = [];
  const fetcher = async address => {
    calls.push(address);
    if (calls.length <= 4) throw reset();
    return new Response('({ use: async name => name })');
  };
  const [first, second] = await Promise.all([ensureUseM({ fetcher, sleepImpl: noWait }), ensureUseM({ fetcher, sleepImpl: noWait })]);
  assert.equal(first, second);
  assert.equal(await first('path'), 'path');
  assert.deepEqual(calls, [...Array(3).fill(USE_M_BOOTSTRAP_URL), ...Array(2).fill(USE_M_BOOTSTRAP_FALLBACK_URL)]);
});

test('retry transport and body failures, release discarded responses, and respect Retry-After', async () => {
  const delays = [];
  const first = new Response('busy', { status: 503, headers: { 'Retry-After': '1' } });
  const replies = [
    first,
    {
      ok: true,
      json: async () => {
        throw reset();
      },
    },
    Response.json({ ok: true }),
  ];
  const logs = [];
  const { data } = await fetchJsonWithRetry(url, { headers: { Authorization: 'secret' } }, { fetchImpl: async () => replies.shift(), sleepImpl: async delay => delays.push(delay), log: message => logs.push(message) });
  assert.equal(first.bodyUsed, true);
  assert.deepEqual(data, { ok: true });
  assert.deepEqual(delays, [1000, 500]);
  assert.doesNotMatch(logs.join(' '), /secret|private/);
});

test('preserve the final response, cancellation and permanent failures without replaying ambiguous writes', async () => {
  for (const [method, status, expected] of [
    ['GET', 401, 1],
    ['GET', 404, 1],
    ['HEAD', 502, 3],
    ['POST', 503, 1],
    ['GET', 429, 1],
  ]) {
    let count = 0;
    const response = await fetchWithRetry(
      url,
      { method },
      {
        sleepImpl: noWait,
        fetchImpl: async () => {
          count++;
          return new Response('final', { status, headers: status === 429 ? { 'Retry-After': '3600' } : {} });
        },
      }
    );
    assert.equal(await response.text(), 'final');
    assert.equal(count, expected);
  }
  for (const [method, error, expected] of [
    ['POST', reset(), 1],
    ['POST', Object.assign(new Error(), { code: 'EAI_AGAIN' }), 3],
    ['GET', new TypeError('invalid URL'), 1],
    ['GET', reset(), 3],
  ]) {
    let count = 0;
    await assert.rejects(
      fetchWithRetry(
        url,
        { method },
        {
          maxAttempts: 3,
          sleepImpl: noWait,
          fetchImpl: async () => {
            count++;
            throw error;
          },
        }
      ),
      caught => caught === error
    );
    assert.equal(count, expected);
  }
  const controller = new AbortController();
  await assert.rejects(
    fetchWithRetry(
      url,
      { signal: controller.signal },
      {
        fetchImpl: async () => {
          throw reset();
        },
        log: () => controller.abort(),
      }
    ),
    { name: 'AbortError' }
  );
});

test('Telegram retries getUpdates with the Telegraf abort-controller shim (#4392)', async () => {
  const controller = { signal: { aborted: false } };
  const payload = { offset: 42, timeout: 50 };
  const updates = [{ update_id: 42 }];
  const delays = [];
  let calls = 0;
  const telegram = installTelegramRateLimitTracker(
    {
      callApi: async (method, params, options) => {
        assert.equal(method, 'getUpdates');
        assert.equal(params, payload);
        assert.equal(options, controller);
        if (++calls === 1) throw reset();
        return updates;
      },
    },
    { tracker: new TelegramRateLimitTracker(), sleep: async delay => delays.push(delay) }
  );
  assert.equal(await telegram.callApi('getUpdates', payload, controller), updates);
  assert.deepEqual(delays, [250]);
  assert.equal(calls, 2);
});

test('Telegram stops polling when the shim aborts during backoff', async () => {
  const controller = { signal: { aborted: false } };
  let calls = 0;
  const telegram = installTelegramRateLimitTracker(
    {
      callApi: async () => {
        calls++;
        throw reset();
      },
    },
    {
      tracker: new TelegramRateLimitTracker(),
      sleep: async () => {
        controller.signal.aborted = true;
      },
    }
  );
  await assert.rejects(telegram.callApi('getUpdates', {}, controller), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('network retries accept shim signals and preserve native abort reasons', async () => {
  const signal = { aborted: false };
  let calls = 0;
  const request = async () => {
    if (++calls === 1) throw reset();
    return 'ok';
  };
  assert.equal(await retryNetwork(request, { signal, sleepImpl: noWait }), 'ok');
  signal.aborted = true;
  await assert.rejects(retryNetwork(request, { signal }), { name: 'AbortError' });
  const reason = new Error('cancelled');
  await assert.rejects(retryNetwork(request, { signal: AbortSignal.abort(reason) }), error => error === reason);
  assert.equal(calls, 2);
});

test('Telegram retries safe reads through admission and avoids duplicate messages', async () => {
  let calls = 0;
  const telegram = installTelegramRateLimitTracker(
    {
      callApi: async () => {
        if (++calls === 1) throw reset();
        if (calls > 2) throw Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' });
        return 'ok';
      },
    },
    { tracker: new TelegramRateLimitTracker(), sleep: noWait }
  );
  assert.equal(await telegram.callApi('getMe'), 'ok');
  await assert.rejects(telegram.callApi('sendMessage', { chat_id: 1 }), /fetch failed/);
  assert.equal(calls, 3);
});

test('a Docker registry failure can recover within the pull deadline', async () => {
  const { pullDockerImage } = await import('../src/lib/docker/pull-detached.mjs');
  const budgets = [];
  const result = await pullDockerImage(['pull', 'example'], {
    timeoutMs: 5000,
    run: async (_cmd, _args, options) => {
      budgets.push(options.timeout);
      if (budgets.length === 1) throw new Error('registry: TLS handshake timeout');
      return { stdout: 'pulled' };
    },
  });
  assert.equal(result.stdout, 'pulled');
  assert.equal(budgets.length, 2);
  assert.ok(budgets[1] < budgets[0]);
});
