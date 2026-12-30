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
