/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkGitIdentity, repairGitIdentity, validateGitIdentity, getGitVersionAsync } from '../src/lib/git/index.mjs';
import { wrapDollarWithGitRetry } from '../src/lib/git/retry.mjs';

const partial = { code: 0, captureStatus: { stdout: 'truncated' } };
const identity = command => ({ code: 0, stdout: command.includes('user.email') ? 'test@example.test' : 'Test User' });

test('missing keys and unreadable identity require different next actions', async () => {
  const missing = await checkGitIdentity(async () => {
    throw Object.assign(new Error('missing'), { code: 1, stderr: '' });
  });
  assert.match(missing.error, /missing/);
  assert.ok(!missing.unavailable);
  for (const bad of [partial, { code: 128 }, { signal: 'SIGTERM' }, { error: new Error('failed') }]) {
    const result = await checkGitIdentity(async command => ({ ...identity(command), ...bad }));
    assert.equal(result.isValid, false);
    assert.equal(result.unavailable, true);
    assert.match(result.error, /could not read/i);
  }
  const denied = await checkGitIdentity(async () => {
    throw Object.assign(new Error('private detail'), { code: 'EACCES' });
  });
  assert.equal(denied.unavailable, true);
  assert.doesNotMatch(denied.error, /private detail/);
});
test('a failed or ambiguous identity repair never verifies as success', async () => {
  for (const target of ['which', '--repair', '--verify']) {
    let calls = 0;
    const result = await repairGitIdentity(async command => {
      if (command.includes('--repair')) calls++;
      return command.includes(target) ? { ...identity(command), code: 2 } : identity(command);
    });
    assert.equal(result.success, false, target);
    assert.equal(calls, target === 'which' ? 0 : 1);
  }
  const result = await repairGitIdentity(async command => {
    if (command.includes('--verify')) throw new Error('ghp_' + 'A'.repeat(36));
    return identity(command);
  });
  assert.doesNotMatch(result.error, /ghp_A/);
});
test('identity validation rejects prefixes and keeps the configured values out of logs', async () => {
  const logs = [];
  const log = async line => logs.push(line);
  assert.equal(await validateGitIdentity(async () => ({ ...partial, stdout: 'prefix' }), { log }), false);
  await validateGitIdentity(async strings => ({ code: 0, stdout: String(strings).includes('user.name') ? 'private-name' : '' }), { log });
  assert.doesNotMatch(logs.join(' '), /private-name/);
});
test('partial tag or SHA output falls back to the package version', async () => {
  const tag = strings => {
    const command = String(strings);
    if (command.includes('--exact-match')) return { code: 1, stdout: '' };
    return command.includes('--short') ? { ...partial, stdout: 'abcdef' } : { code: 0, stdout: 'v1.2.3' };
  };
  assert.equal(await getGitVersionAsync(() => tag, 'published'), 'published');
});
test('the shared retry tag preserves cancellation for bound Git operations', async () => {
  const cancellation = new AbortController();
  cancellation.abort();
  let calls = 0;
  const tag = () => {
    calls++;
    return { code: 0, stdout: 'ok' };
  };
  const bound = wrapDollarWithGitRetry(() => tag)({ signal: cancellation.signal });
  await assert.rejects(async () => bound`git fetch origin`, { name: 'AbortError' });
  assert.equal(calls, 0);
});

import { retryGitHubOperationSync } from '../src/lib/github/operation-retry-sync.mjs';
import { createCommandRetries } from '../src/lib/github/command-retry.mjs';
test('release commands and quota waits respect cancellation before any further effect', async () => {
  const controller = new AbortController();
  const signal = controller.signal;
  let calls = 0;
  const { ghCmdRetry } = createCommandRetries({
    log: async message => {
      if (message.includes('Waiting')) controller.abort();
    },
    sleep: assert.fail,
  });
  await assert.rejects(
    ghCmdRetry(
      async () => {
        calls++;
        return { code: 1, stderr: 'API rate limit exceeded. x-ratelimit-reset: ' + (Math.floor(Date.now() / 1000) + 1) };
      },
      { signal }
    ),
    { name: 'AbortError' }
  );
  assert.equal(calls, 1);
  assert.throws(() => retryGitHubOperationSync(assert.fail, { signal }), { name: 'AbortError' });
});
