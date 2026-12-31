/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { hasForcePushOptIn, installGitPushGuard, PRE_PUSH_GUARD_SCRIPT } from '../src/lib/git/push-guard.mjs';
import { buildCloneStatusFeedback } from '../src/lib/git/clone-status.mjs';
import { prepareDockerIsolationStart } from '../src/lib/docker/isolation/index.mjs';

test('an interrupted hook upgrade preserves the last executable guard', async t => {
  const homeDir = await fs.mkdtemp(join(tmpdir(), 'guard-'));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  const options = { homeDir, env: {} };
  const installed = await installGitPushGuard(options);
  assert.equal(installed.installed, true);
  const fsImpl = {
    promises: {
      ...fs,
      writeFile: async path => {
        await fs.writeFile(path, 'partial');
        throw new Error('ENOSPC');
      },
    },
  };
  const interrupted = await installGitPushGuard({ ...options, fsImpl });
  assert.equal(interrupted.installed, false);
  assert.equal(await fs.readFile(installed.hookPath, 'utf8'), PRE_PUSH_GUARD_SCRIPT);
  assert.deepEqual(await fs.readdir(installed.dir), ['pre-push']);
});
test('refusal never prints remote credentials', () => {
  const remote = new URL('https://example.test/owner/repo');
  remote.username = 'example';
  remote.password = 'secret-value';
  const url = remote.href;
  const result = spawnSync('sh', ['-c', PRE_PUSH_GUARD_SCRIPT, 'hook', url, url], { encoding: 'utf8', env: { PATH: process.env.PATH }, input: '(delete) ' + '0'.repeat(40) + ' refs/heads/main ' + '1'.repeat(40) + '\n' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /delete a remote ref/);
  assert.doesNotMatch(result.stderr, /secret-value/);
});
test('only an effective force push opt-in reaches the guard', () => {
  const flag = '--allow-fork-divergence-resolution-using-force-push-with-lease';
  for (const args of [
    ['--', flag],
    [flag, 'false'],
    [flag, flag + '=false'],
    [flag, flag.replace('--', '--no-')],
  ])
    assert.equal(hasForcePushOptIn(args), false);
  assert.equal(hasForcePushOptIn([flag + '=false', flag]), true);
});
test('unavailable routed hooks warn once without forwarding host paths', async () => {
  const warnings = [];
  await prepareDockerIsolationStart('solve', ['https://github.com/o/r/issues/1'], { sessionId: 'guard', tool: 'claude', homeDir: '/example', env: {}, existsSync: () => true, useRouter: true, routerToken: 'synthetic', installGuard: async () => ({ installed: false, error: '/private/secret' }), log: async line => warnings.push(line) });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /push guard/i);
  assert.doesNotMatch(warnings[0], /private/);
});
test('clone feedback cannot leak credential filenames or close its own code fence', () => {
  const value = 'ghp_' + 'L'.repeat(36);
  const prompt = buildCloneStatusFeedback({ statusLines: [' M ' + value], neutralized: ['a\n```\n' + value], changes: ['?? ' + value] }).join('\n');
  assert.doesNotMatch(prompt, /ghp_L/);
  assert.equal(prompt.split('\n').filter(line => line === '```').length, 4);
});
