/** @hive-mind-test-suite default */
// Keep the finite standalone reproduction reusable outside the test runner.
import '../experiments/issue-3785/probe-gemini-docker-projection.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { geminiStorageDockerProjection } from '../src/lib/agents/gemini/auth-docker.mjs';

test('Gemini projection ignores other agents and refuses missing storage after selection', async () => {
  const env = { HIVE_MIND_GEMINI_AUTH_IDENTITY: '12:34' };
  assert.equal(await geminiStorageDockerProjection({ tool: 'codex', env }), null);
  assert.equal(await geminiStorageDockerProjection({ tool: 'gemini', env: {} }), null);
  await assert.rejects(geminiStorageDockerProjection({ tool: 'gemini', env }), /refusing credential\/history fallback/);
});
