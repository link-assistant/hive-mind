/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sweepPrDescription, sweepPrConversationComments } from '../src/lib/github/logs/post-finish-sanitization-sweep.mjs';
const args = { owner: 'o', repo: 'r', prNumber: 7, botLogin: 'bot' };
const body = 'ghp_' + 'A'.repeat(36);
const fake =
  (initial, receipt = {}) =>
  options =>
  async () => ({ code: 0, stdout: JSON.stringify(options.stdin && options.stdin !== 'ignore' ? receipt : initial) });
test('incomplete comment inventory and error objects never certify a clean sweep', async () => {
  assert.equal((await sweepPrConversationComments({ ...args, $: fake({ message: 'denied' }) })).errors, 1);
  assert.equal((await sweepPrDescription({ ...args, $: fake({ message: 'denied' }) })).errors, 1);
});
test('successful PATCH with stale contents does not prove redaction', async () => {
  const stats = await sweepPrDescription({ ...args, $: fake({ number: 7, body }, { number: 7, body }) });
  assert.equal(stats.edited, 0);
  assert.equal(stats.errors, 1);
});

import { repairPullRequestBodyLinks, repairPullRequestCommentLinks } from '../src/lib/github/pulls/pr-image-link-repair.mjs';

const shot = '![shot](https://github.com/o/r/blob/feature/docs/shot.png?raw=true)';
const imageApi =
  (receipt, source = { code: 1, stderr: 'gh: Not Found (HTTP 404)' }) =>
  options =>
  async (strings, ...values) => {
    const cmd = String.raw(strings, ...values);
    if (cmd.includes('PATCH')) return { code: 0, stdout: JSON.stringify({ ...JSON.parse(options.stdin), ...receipt }) };
    if (cmd.includes('/comments')) return { code: 0, stdout: JSON.stringify([[], [{ id: 9, user: { login: 'bot' }, body: shot }]]) };
    if (cmd.includes('/contents/')) return cmd.includes('fork/repo') ? { code: 0, stdout: 'b'.repeat(40) } : source;
    return { code: 0, stdout: JSON.stringify({ number: 7, body: shot, head: { ref: 'feature', sha: 'a'.repeat(40), repo: { full_name: 'fork/repo' } }, base: { ref: 'main' } }) };
  };
test('image repair counts only verified PATCH contents and target IDs across all comment pages', async () => {
  for (const repair of [repairPullRequestBodyLinks, repairPullRequestCommentLinks]) {
    for (const receipt of [
      { id: 8, number: 8 },
      { id: 9, number: 7, body: shot },
    ]) {
      const stats = await repair({ ...args, $: imageApi(receipt) });
      assert.deepEqual([stats.errors, stats.edited, stats.repaired, stats.repairs.length], [1, 0, 0, 0]);
    }
    const stats = await repair({ ...args, $: imageApi({ id: 9, number: 7 }) });
    assert.deepEqual([stats.errors, stats.edited, stats.repaired], [0, 1, 1]);
  }
});
test('incomplete image probes cannot establish absence', async () => {
  for (const source of [
    { code: 0, stdout: '' },
    { code: 1, stderr: 'Not Found' },
    { code: 1, stderr: 'HTTP 404', signal: 'SIGTERM' },
  ]) {
    const stats = await repairPullRequestBodyLinks({ ...args, $: imageApi({ number: 7 }, source) });
    assert.deepEqual([stats.errors, stats.edited], [1, 0]);
  }
});
