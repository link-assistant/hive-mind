// @hive-mind-test-suite default,pr-essential
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { networkFailure, backoff, withNetworkSlot } from '../src/lib/network/policy.mjs';
import { fetchJsonWithRetry, fetchWithRetry } from '../src/lib/network/retry.mjs';
import { wrapRunnerWithTransientRetry } from '../src/lib/github/operation-retry.mjs';
import { Transport } from '../src/lib/git-hosting/transport.mjs';
import { hosts } from '../src/lib/git-hosting/hosts.mjs';
import { classifyRetryableError } from '../src/lib/agents/tools/runtime/retry.mjs';

const quiet = () => {};
const reset = () => Object.assign(new Error('ECONNRESET https://user:secret@example.invalid/private'), { code: 'ECONNRESET' });
const target = 'https://example.invalid';
test('classify network errors by stage and delivery certainty without publishing sensitive input', () => {
  for (const code of ['ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) {
    const failure = Object.assign(reset(), { code });
    assert.deepEqual(networkFailure(failure, { write: true, stage: 'connection' }), { code, stage: 'connection', transient: true, retry: true, certainty: 'unsent' });
    assert.equal(networkFailure(failure, { write: true, received: true }).retry, false);
  }
  for (const fault of [reset(), new Error('broken pipe'), new Error('stream stalled'), { status: 502 }, new SyntaxError('partial body')]) {
    const write = networkFailure(fault, { write: true, received: true });
    assert.equal(write.retry, false);
    assert.equal(write.certainty, 'unknown');
    assert.equal(networkFailure(fault, { received: true }).retry, true);
    assert.doesNotMatch(JSON.stringify(write), /secret|private/);
  }
  for (const [fault, code] of [
    [{ status: 401 }, 'authentication'],
    [{ status: 403 }, 'permission'],
    [{ status: 407 }, 'proxy-authentication'],
    [{ name: 'AbortError' }, 'cancelled'],
    [Object.assign(reset(), { code: 'CERT_HAS_EXPIRED' }), 'certificate'],
  ]) {
    assert.equal(networkFailure(fault).code, code);
    assert.equal(networkFailure(fault).retry, false);
  }
  assert.equal(classifyRetryableError('SSL error: certificate verify failed').isRetryable, false);
  assert.equal(backoff(2, { base: 1000, random: () => 0 }), 1600);
  assert.equal(backoff(2, { base: 1000, random: () => 1, after: 5000 }), 5000);
});

test('per-service limits release on exceptions and cancelled waiters leave independent work available', async () => {
  const release = Promise.withResolvers();
  const first = withNetworkSlot('one', null, () => release.promise, 1);
  const abort = new AbortController();
  const waiting = withNetworkSlot('one', abort.signal, () => assert.fail('cancelled'), 1);
  let calls = 0;
  const second = withNetworkSlot('one', null, () => ++calls, 1);
  assert.equal(await withNetworkSlot('two', null, () => true, 1), true);
  abort.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(calls, 0);
  release.reject(reset());
  await assert.rejects(first, { code: 'ECONNRESET' });
  assert.equal(await second, 1);
});

test('a failed body is retried for reads only and every transfer retains its own deadline', async () => {
  const replies = ['{"broken":', '{"ok":true}'];
  const parent = new AbortController();
  const { data } = await fetchJsonWithRetry(
    target,
    { signal: parent.signal },
    {
      sleepImpl: quiet,
      fetchImpl: async (_, init) => {
        assert.notEqual(init.signal, parent.signal);
        return new globalThis.Response(replies.shift());
      },
    }
  );
  assert.equal(data.ok, true);
  assert.equal(replies.length, 0);
  let writes = 0;
  await assert.rejects(
    fetchJsonWithRetry(
      target,
      { method: 'POST' },
      {
        sleepImpl: quiet,
        fetchImpl: async () => {
          writes++;
          return new globalThis.Response('{');
        },
      }
    ),
    SyntaxError
  );
  assert.equal(writes, 1);
  const aborted = new AbortController();
  await assert.rejects(
    fetchWithRetry(
      target,
      { signal: aborted.signal },
      {
        fetchImpl: async (_, init) => {
          aborted.abort();
          init.signal.throwIfAborted();
        },
      }
    ),
    { name: 'AbortError' }
  );
});

for (const name of Object.keys(hosts)) {
  test(name + ' recovers an interrupted stream and does not duplicate an accepted mutation', async () => {
    let reads = 0;
    let writes = 0;
    const api = new Transport(name, {
      apiOnly: true,
      env: {},
      fetch: async (_, init) => {
        if (init.method === 'POST') {
          writes++;
          throw reset();
        }
        if (++reads === 1)
          return {
            ok: true,
            status: 200,
            text: async () => {
              throw reset();
            },
          };
        return new globalThis.Response('{"id":42}');
      },
    });
    assert.equal((await api.request('fixture')).id, 42);
    await assert.rejects(api.request('fixture', { method: 'POST', body: {} }), { code: 'ECONNRESET' });
    assert.equal(writes, 1);
    assert.equal(reads, 2);
  });
}

test('Git and GitHub subprocesses preserve an uncertain result without repeating a side effect', async () => {
  for (const [command, args] of [
    ['git', ['push', 'origin', 'branch']],
    ['gh', ['pr', 'merge']],
    ['gh', ['issue', 'create']],
    ['gh', ['api', 'graphql', '-f', 'query=mutation { post }']],
    ['gh', ['api', 'repos', '-X', 'DELETE']],
  ]) {
    for (const message of ['HTTP 503', 'connection reset by peer', 'unexpected EOF', 'TLS certificate verify failed', 'timeout awaiting response headers']) {
      let attempts = 0;
      const invoke = wrapRunnerWithTransientRetry(
        () => {
          attempts++;
          throw new Error(message);
        },
        { log: quiet, sleep: quiet, maxAttempts: 3 }
      );
      await assert.rejects(invoke(command, args), { message });
      assert.equal(attempts, 1, command + ' ' + args[0] + ' ' + message);
    }
  }
});

test('a lost push acknowledgement reads the exact remote ref and retries only confirmed absence', async () => {
  const { verifyPreservationPush } = await import('../src/lib/git/critical-error-commit.mjs');
  const ref = 'refs/heads/recovery/topic';
  const commit = 'abc';
  for (const outcome of ['confirmed', 'absent', 'unavailable', 'changed']) {
    let calls = 0;
    let remote = outcome === 'changed' ? 'other' : null;
    const send = async retry => {
      calls++;
      if (outcome === 'confirmed' || retry) remote = commit;
      return { code: 128, stderr: 'connection reset by peer' };
    };
    const read = async () => ({ code: outcome === 'unavailable' ? 1 : 0, stdout: remote ? remote + '\t' + ref + '\n' : '' });
    const result = await verifyPreservationPush({ commit, ref, read, send, canCreate: true });
    assert.equal(calls, outcome === 'absent' ? 2 : 1);
    assert.equal(result.code === 0, remote === commit);
    if (remote !== commit) assert.ok(result.unconfirmed);
  }
});

test('a saturated service holds slots through body verification and bounds admission', async () => {
  const body = Promise.withResolvers();
  let transfers = 0;
  const options = {
    fetchImpl: async () => {
      transfers++;
      return { ok: true, json: () => body.promise };
    },
  };
  const reads = Array.from({ length: 6 }, () => fetchJsonWithRetry(target, {}, options));
  const keepAlive = setTimeout(() => body.resolve('deadline missed'), 2000);
  try {
    await assert.rejects(fetchJsonWithRetry(target, {}, { ...options, timeoutMs: 20 }), { name: 'TimeoutError' });
    assert.equal(transfers, 6);
    assert.equal((await fetchJsonWithRetry('https://other.invalid', {}, { fetchImpl: async () => new globalThis.Response('42') })).data, 42);
  } finally {
    body.resolve('ok');
    clearTimeout(keepAlive);
    await Promise.all(reads);
  }
});

test('an interrupted invitation list cannot be reported as zero pending invitations', async () => {
  const { pendingInvitations } = await import('../src/lib/github/auth/telegram-accept-invitations.mjs');
  await assert.rejects(
    pendingInvitations(async () => {
      throw reset();
    }),
    { code: 'ECONNRESET' }
  );
  await assert.rejects(
    pendingInvitations(async () => ({ stdout: '[[' })),
    SyntaxError
  );
  const list = await pendingInvitations(async args => {
    assert.deepEqual(args.slice(-2), ['--paginate', '--slurp']);
    return { stdout: args[1].includes('repository') ? '[[],[{"id":42}]]' : '[[]]' };
  });
  assert.deepEqual(list, { repoInvitations: [{ id: 42 }], pendingOrgs: [] });
});
