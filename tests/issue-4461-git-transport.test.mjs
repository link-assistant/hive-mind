/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withTarget } from '../src/lib/git-hosting/context.mjs';
import { ensureAuthenticatedGitTransport, ensureGlobalCredentialHelper, hasGitAuthConfig, readGitConfigCount, resolveGitHubToken } from '../src/lib/github/repositories/git-auth-transport.mjs';
import { assertGhAuthenticatedInToolEnv, prepareToolGhAuth, resolveGhAuthEnv } from '../src/lib/github/auth/tool-env-gh-auth.mjs';

const ok = { code: 0, stdout: 'fixture\n' };
const partial = { ...ok, captureStatus: { stdout: 'truncated' } };
const missing = { code: 1, stdout: '', stderr: '' };
function command(replies, calls = []) {
  return options =>
    (strings, ...values) => {
      calls.push({ text: String.raw(strings, ...values), options });
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    };
}

test('incomplete reads cannot authenticate a tool or supply a Git credential', async () => {
  for (const reply of [partial, { ...ok, code: 1 }, { ...ok, signal: 'SIGTERM' }, { ...ok, error: new Error('private') }]) {
    const run = async () => reply;
    assert.equal((await resolveGitHubToken({ $: command([reply]), env: {} })).token, null);
    assert.equal((await resolveGhAuthEnv({ env: {}, run })).GH_TOKEN, undefined);
    await assert.rejects(assertGhAuthenticatedInToolEnv({ toolEnv: {}, run }), { code: 'GH_AUTH_UNVERIFIED' });
    await assert.rejects(
      withTarget({ provider: 'gitlab' }, () => prepareToolGhAuth({ env: {}, run })),
      /GitLab/
    );
  }
});
test('token probes target the public host and never expose raw failures', async () => {
  const calls = [];
  const env = { GH_HOST: 'other.example' };
  const token = await resolveGitHubToken({ $: command([ok], calls), env });
  assert.equal(token.token, 'fixture');
  assert.match(calls[0].text, /--hostname github\.com/);
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  const logs = [];
  for (const result of [{ ...missing, stderr: 'private' }, new Error('private'), { ...ok, stdout: 'private\nsecond' }]) {
    const outcome = await ensureAuthenticatedGitTransport({ $: command([result]), env, log: line => logs.push(line) });
    assert.equal(outcome.status, 'no-token');
    assert.doesNotMatch(JSON.stringify([outcome, logs]), /private/);
  }
  for (const host of ['other.example', 'github.com@other.example', 'github.com/other']) {
    const vars = { GH_TOKEN: 'fixture' };
    await ensureAuthenticatedGitTransport({ env: vars, hosts: [host] });
    assert.equal(vars.GIT_CONFIG_COUNT, undefined);
  }
});
test('only effective Authorization headers count and concurrent setup appends once', async () => {
  const env = { GH_TOKEN: 'fixture', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: 'X-Trace: example' };
  assert.equal(hasGitAuthConfig(env), false);
  const outcomes = await Promise.all([ensureAuthenticatedGitTransport({ env }), ensureAuthenticatedGitTransport({ env })]);
  assert.deepEqual(outcomes.map(result => result.status).sort(), ['already-configured', 'applied']);
  assert.equal(env.GIT_CONFIG_COUNT, '2');
  assert.equal(hasGitAuthConfig(env), true);
  assert.equal(hasGitAuthConfig({ ...env, GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_2: env.GIT_CONFIG_KEY_0, GIT_CONFIG_VALUE_2: '' }), false);
  for (const count of ['2oops', '999999999999999999999']) assert.equal(readGitConfigCount({ GIT_CONFIG_COUNT: count }), 0);
});
test('credential helper requires a complete read before setup and verification after it', async () => {
  for (const failure of [partial, { ...missing, stderr: 'denied' }, { ...ok, code: 128 }, new Error('private')]) {
    const calls = [];
    const result = await ensureGlobalCredentialHelper({ $: command([failure, ok], calls) });
    assert.equal(result.status, 'failed');
    assert.equal(calls.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  for (const [setup, readback, status] of [
    [ok, partial, 'failed'],
    [ok, missing, 'failed'],
    [ok, ok, 'configured'],
    [new Error('lost'), ok, 'configured'],
  ]) {
    const calls = [];
    const result = await ensureGlobalCredentialHelper({ $: command([missing, setup, readback], calls) });
    assert.equal(result.status, status);
    assert.equal(calls.length, 3);
    assert.match(calls[1].text, /setup-git --hostname github\.com/);
    assert.ok(calls.every(call => call.options.signal instanceof AbortSignal));
  }
});
test('tool preflight pins both GitHub calls and suppresses actual config and token values', async () => {
  const vars = await prepareToolGhAuth({
    env: { GH_HOST: 'enterprise.example' },
    run: async (file, args) => {
      assert.deepEqual(args.slice(2), ['--hostname', 'github.com']);
      return ok;
    },
  });
  assert.equal(vars.GH_HOST, 'github.com');
  const toolEnv = { GH_TOKEN: 'private-token-value', GH_CONFIG_DIR: '/tmp/private-config' };
  await assert.rejects(
    assertGhAuthenticatedInToolEnv({
      toolEnv,
      run: async () => {
        throw new Error('HTTP 401 ' + toolEnv.GH_TOKEN + ' ' + toolEnv.GH_CONFIG_DIR);
      },
    }),
    error => error.code === 'GH_AUTH_REQUIRED' && !/private/.test(error.message)
  );
});

test('a longer numeric code is not an HTTP credential denial', async () => {
  await assert.rejects(
    assertGhAuthenticatedInToolEnv({
      toolEnv: {},
      run: async () => {
        throw Object.assign(new Error('probe'), { stderr: 'HTTP 4010' });
      },
    }),
    { code: 'GH_AUTH_UNVERIFIED' }
  );
});
