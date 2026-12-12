/**
 * Issue #4261, section 8: inside a Docker task container `~/.hive-mind/state`
 * is not writable, so the agentic CLI refresh must be a quiet skip, not a
 * "refresh failed — EACCES" warning.
 * @hive-mind-test-suite default
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureAgenticCliFreshness } from '../src/agentic-cli-freshness.lib.mjs';

const env = { HIVE_MIND_AGENTIC_CLI_AUTO_UPDATE: 'true' };

test('EACCES on the state directory is reported as a skip with its reason', async () => {
  const lines = [];
  const updateImpl = async () => {
    throw Object.assign(new Error("EACCES: permission denied, mkdir '/home/box/.hive-mind/state'"), { code: 'EACCES', path: '/home/box/.hive-mind/state' });
  };
  const result = await ensureAgenticCliFreshness({ tools: ['claude'], env, verbose: true, log: async line => lines.push(line), updateImpl });
  assert.equal(result.status, 'skipped');
  assert.match(result.reason, /not writable \(EACCES\)/);
  assert.ok(!lines.some(line => /refresh failed/.test(line)), lines.join('\n'));
  assert.ok(lines.some(line => /skipped — the update state directory is not writable/.test(line)));
});

test('other failures are still reported as errors', async () => {
  const result = await ensureAgenticCliFreshness({ tools: ['claude'], env, updateImpl: async () => Promise.reject(new Error('boom')) });
  assert.equal(result.status, 'error');
});
