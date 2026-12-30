/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOrCheckoutBranch, validateBranchInArgs } from '../src/lib/github/repositories/branch.mjs';

const sha = 'a'.repeat(40);
const partial = { captureStatus: { stdout: 'truncated' } };
const ok = stdout => ({ code: 0, stdout });
function setup(run) {
  const logs = [];
  const calls = [];
  const args = {
    issueNumber: 4,
    crypto: { randomBytes: () => Buffer.alloc(6) },
    tempDir: '/tmp/path with spaces',
    owner: 'team',
    repo: 'project',
    argv: {},
    defaultBranch: 'main',
    log: async text => logs.push(text),
    formatAligned: (...parts) => parts.join(' '),
    $:
      options =>
      async (strings, ...values) => {
        const command = String.raw(strings, ...values);
        calls.push({ command, options });
        return run(command);
      },
  };
  return { args, calls, logs };
}
test('a truncated or interrupted branch name is never proof of checkout', async () => {
  for (const extra of [partial, { signal: 'SIGTERM' }, { error: new Error('failed') }]) {
    const { args } = setup(cmd => (cmd.includes('--show-current') ? { ...ok('issue-4-000000000000'), ...extra } : ok('')));
    await assert.rejects(createOrCheckoutBranch(args), /verification failed/i);
  }
});
test('branch diagnostics never echo credentials or treat positional text as flags', () => {
  const remote = new URL('https://github.com/me/demo');
  remote.username = 'user';
  remote.password = 'private';
  const bad = ['--base-branch', remote.href];
  assert.doesNotMatch(validateBranchInArgs(bad), /private/);
  assert.equal(validateBranchInArgs(['--', ...bad]), null);
});
test('a lost push reply is reconciled once without resetting local work or replaying a write', async () => {
  for (const reply of [ok(sha + '\trefs/heads/feature\n'), ok(sha + '\trefs/heads/other\n'), { ...ok(sha + '\trefs/heads/feature\n'), ...partial }]) {
    const { args, calls, logs } = setup(cmd => {
      if (cmd === 'git remote') return ok('origin\nupstream\n');
      if (cmd.includes('show-ref') && cmd.includes('origin/feature')) return { code: 1, stdout: '' };
      if (cmd.includes('rev-parse')) return ok(sha);
      if (cmd.includes('git push ')) throw new Error('private');
      if (cmd.includes('ls-remote')) return reply;
      if (cmd.includes('--show-current')) return ok('issue-4-000000000000');
      return ok('');
    });
    args.argv.baseBranch = 'feature';
    const result = createOrCheckoutBranch(args);
    if (reply.stdout.includes('other') || reply.captureStatus) await assert.rejects(result, /unverified/i);
    else assert.equal(await result, 'issue-4-000000000000');
    assert.equal(calls.filter(({ command }) => command.includes('git push ')).length, 1);
    assert.ok(calls.some(({ command }) => command.includes('refs/heads/feature:refs/remotes/upstream/feature')));
    assert.ok(calls.some(({ command }) => command.includes('--force-with-lease=refs/heads/feature: origin ' + sha + ':refs/heads/feature')));
    assert.ok(calls.every(({ command, options }) => !command.includes('checkout -B') && options.signal && !options.mirror));
    assert.doesNotMatch(logs.join(' '), /private/);
  }
});
