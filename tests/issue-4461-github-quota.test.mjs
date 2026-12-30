/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { withTarget } from '../src/lib/git-hosting/context.mjs';

test('GitHub quota probes coalesce across targets, expire and discard failures', async t => {
  const exec = childProcess.exec;
  const calls = [];
  const deadlines = [];
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', ms => {
    const signal = calls.length !== 1 ? new AbortController().signal : controller.signal;
    deadlines.push({ ms, signal });
    return signal;
  });
  childProcess.exec = (command, options, done) => {
    calls.push({ command, options, done });
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.exec = exec;
    syncBuiltinESMExports();
  });
  const { getGitHubRateLimits } = await import('../src/lib/limits/index.mjs');
  const start = async expected => {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, expected);
    const { command, options, done } = calls.at(-1);
    assert.equal(command, 'gh api rate_limit');
    assert.equal(options.timeout, 60_000);
    assert.ok(deadlines.some(({ ms, signal }) => ms === options.timeout && options.signal === signal));
    return done;
  };
  const requests = ['gitlab', 'github', 'bitbucket'].map(provider => withTarget({ provider }, () => getGitHubRateLimits()));
  (await start(1))(new Error('permission denied: private fixture'));
  for (const reply of await Promise.all(requests)) {
    assert.equal(reply.success, false);
    assert.doesNotMatch(reply.error, /private fixture/);
  }
  const stalled = getGitHubRateLimits();
  await start(2);
  controller.abort(new globalThis.DOMException('deadline', 'TimeoutError'));
  assert.match((await stalled).error, /timed out/);
  const core = { limit: 100, remaining: 0, used: 100, reset: 2000000000 };
  const responses = [{ resources: { core: { ...core, used: null } } }, { message: 'private fixture', errors: [{}], resources: { core } }, { resources: { core } }];
  for (const [index, data] of responses.entries()) {
    const result = getGitHubRateLimits();
    (await start(index + 3))(null, { stdout: JSON.stringify(data) });
    const reply = await result;
    assert.equal(reply.success, index === 2);
    if (reply.success) assert.equal(reply.githubRateLimit.usedPercentage, 100);
  }
});
