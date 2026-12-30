/** @hive-mind-test-suite default,pr-essential */
import { recordThinking } from '../src/lib/agents/effective-thinking.mjs';
import { resolveCodexReasoningEffort } from '../src/lib/agents/codex/runtime/options.mjs';
import { attachLogToGitHub } from '../src/lib/github/index.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = await mkdtemp(join(tmpdir(), 'issue4365-'));
try {
  // Fallback invocations share state with the original arguments used to publish the log.
  const argv = { tool: 'codex', model: 'astra', _thinking: {} };
  for (const [targetType, targetNumber, model, level, errorMessage] of [
    // The first upload has only the original arguments. Later ones have execution data.
    ['pr', 1, null, 'low', null],
    ['issue', 2, 'gpt-6.3-astra', 'low', 'interrupted'],
    ['pr', 3, 'gpt-6-sol', 'off', null],
    ['issue', 4, 'unknown-coder', null, 'failed'],
  ]) {
    const logFile = join(dir, targetNumber + '.log');
    await writeFile(logFile, 'Test transcript\n'.repeat(10));
    const bodies = [];
    const $ = first => async () => {
      if (first?.stdin) bodies.push(JSON.parse(first.stdin).body);
      return { code: 0, stdout: first?.stdin ? JSON.stringify({ id: 12345, body: JSON.parse(first.stdin).body }) : 'public', stderr: '' };
    };
    if (model) {
      const attempt = { ...argv, model };
      recordThinking(attempt, resolveCodexReasoningEffort(attempt).reasoningEffort);
    }
    await attachLogToGitHub({ logFile, targetType, targetNumber, owner: 'test', repo: 'test', $, log: async () => {}, recordResources: async () => {}, requestedModel: 'astra', tool: 'codex', argv, errorMessage, thinkingInfo: 'off (disabled)' });
    assert.equal(bodies.length, 1);
    const lines = bodies[0].split('\n').filter(l => l.includes('Thinking level:'));
    assert.deepEqual(lines, level === null ? [] : ['- Thinking level: ' + level]);
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
