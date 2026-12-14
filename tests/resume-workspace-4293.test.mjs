/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { access, rm } from 'node:fs/promises';
import { test } from 'node:test';

// Use the installed dependencies and keep this regression independent of the registry.
globalThis.use = name => import(name.replace(/@\d[^/]*$/, ''));
const { setupTempDirectory } = await import('../src/solve.repository.lib.mjs');

test('resume allocates a checkout without looking for a log beside the installed solve script', async t => {
  const messages = [];
  t.mock.method(console, 'log', line => messages.push(line));
  t.mock.method(console, 'warn', line => messages.push(line));
  for (const tool of ['codex', 'claude']) {
    messages.length = 0;
    const resume = tool === 'codex' ? '42930000-0000-4000-a000-000000000001' : '42930000-0000-4000-a000-000000000002';
    const result = await setupTempDirectory({ tool, resume });
    t.after(() => rm(result.tempDir, { recursive: true, force: true }));
    await access(result.tempDir);
    assert.equal(result.isResuming, resume);
    assert.equal(result.needsClone, true);
    assert.doesNotMatch(messages.join('\n'), /Session log.*not found/);
    assert.equal(
      messages.some(line => line.includes('Claude Code sessions are tied to working directory paths')),
      tool === 'claude'
    );
  }
});
