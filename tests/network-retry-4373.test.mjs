// @hive-mind-test-suite default
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchWithRetry, fetchJsonWithRetry } from '../src/network-retry.lib.mjs';
import { ensureUseM, USE_M_BOOTSTRAP_URL, USE_M_BOOTSTRAP_FALLBACK_URL } from '../src/use-m-bootstrap.lib.mjs';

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
