// @hive-mind-test-suite default
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { supportsCodexFlags, reasoningFlags, tierFlags } from '../src/lib/agents/codex/cli-flags.mjs';
test('use supported reasoning and tier flags on Codex 0.180 and retain legacy config for older binaries', () => {
  const native = supportsCodexFlags('codex-cli 0.180.0');
  assert.deepEqual(reasoningFlags(native, 'high'), ['--effort', 'high', '--reasoning-summary', 'auto']);
  assert.deepEqual(tierFlags(native, ['-c', 'service_tier=default']), ['--service-tier', 'default']);
  for (const legacy of ['codex-cli 0.155.0', 'unrecognized']) assert.deepEqual(reasoningFlags(supportsCodexFlags(legacy), 'high', false), ['-c', 'model_reasoning_effort=high']);
});
