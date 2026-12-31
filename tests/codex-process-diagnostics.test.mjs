/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildCodexMemoryBudgetPrompt, findCodexStderrError, normalizeCodexExit } from '../src/lib/agents/codex/runtime/process-exit.mjs';
import { CODEX_LAST_MESSAGE_MAX_BYTES, readCodexLastMessage } from '../src/lib/agents/codex/runtime/last-message.mjs';

test('budget guidance requires a finite positive limit and tolerates missing current use', () => {
  for (const snapshot of [null, {}, { limitBytes: null }, { limitBytes: Infinity }, { limitBytes: 0 }]) assert.equal(buildCodexMemoryBudgetPrompt(snapshot), '');
  const prompt = buildCodexMemoryBudgetPrompt({ limitBytes: 1024 ** 3 });
  assert.match(prompt, /1\.00 GiB/);
  assert.doesNotMatch(prompt, /headroom|NaN/);
  assert.match(buildCodexMemoryBudgetPrompt({ limitBytes: 1024, currentBytes: 2048 }), /headroom is 0\.00 GiB/);
});

test('signal normalization preserves normal failures and interruptions', () => {
  assert.deepEqual(normalizeCodexExit({ code: 127 }), { exitCode: 127, signal: null });
  assert.deepEqual(normalizeCodexExit({ code: 130 }), { exitCode: 130, signal: 'SIGINT' });
  assert.deepEqual(normalizeCodexExit({ code: null, signal: 'SIGTERM' }), { exitCode: 143, signal: 'SIGTERM' });
  assert.equal(normalizeCodexExit({ code: null }).exitCode, 1);
});

test('plain diagnostics are bounded and include missing executable errors', () => {
  assert.equal(findCodexStderrError('sh: 1: codex: not found'), 'sh: 1: codex: not found');
  assert.equal(findCodexStderrError(`Error: ${'x'.repeat(2048)}`).length, 1024);
  assert.equal(findCodexStderrError('normal progress\n{"error":"echo"}', 'Error: actual failure'), 'Error: actual failure');
});

test('extracted final-message reader retains missing-file handling and the 1 MiB cap', { timeout: 10000 }, async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'codex-message-test-'));
  const file = path.join(tempDir, 'last.txt');
  try {
    assert.equal((await readCodexLastMessage(file)).readError.code, 'ENOENT');
    await writeFile(file, '  Done.\n');
    assert.deepEqual(await readCodexLastMessage(file), { lastMessage: 'Done.', readError: null });
    await writeFile(file, 'x'.repeat(CODEX_LAST_MESSAGE_MAX_BYTES + 1024));
    const { lastMessage, readError } = await readCodexLastMessage(file);
    assert.equal(readError, null);
    assert.match(lastMessage, /last message truncated/);
    assert.ok(lastMessage.length < CODEX_LAST_MESSAGE_MAX_BYTES + 512);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Codex never treats a linked or replaced file as the final response', async t => {
  const fs = await import('node:fs/promises');
  const root = await mkdtemp(path.join(os.tmpdir(), 'last message '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = path.join(root, 'other');
  await writeFile(original, 'unrelated');
  for (const name of ['link', 'symlink']) {
    const file = path.join(root, name);
    await fs[name](original, file);
    const result = await readCodexLastMessage(file);
    assert.equal(result.lastMessage, null);
    assert.ok(result.readError);
  }
});

test('attempt files are isolated, failed setup cleans up and prepared commands retain their input', async t => {
  const { withCodexAttemptFiles } = await import('../src/lib/agents/codex/runtime/last-message.mjs');
  const fs = await import('node:fs/promises');
  const root = await mkdtemp(path.join(os.tmpdir(), 'attempt test '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = fn => withCodexAttemptFiles(path.join(root, 'codex_prompt_'), fn, assert.fail);
  const prepared = await run(async ({ promptFile }) => {
    await writeFile(promptFile, 'prepared');
    return { preparedOnly: true, promptFile };
  });
  await assert.rejects(
    run(async ({ promptFile, lastMessageFile }) => {
      assert.notEqual(path.dirname(promptFile), path.dirname(prepared.promptFile));
      if (process.platform !== 'win32') assert.equal((await fs.stat(path.dirname(promptFile))).mode & 0o077, 0);
      await writeFile(promptFile, 'private');
      await writeFile(lastMessageFile, 'partial');
      throw new Error('interrupted');
    }),
    /interrupted/
  );
  assert.deepEqual(await fs.readdir(root), [path.basename(path.dirname(prepared.promptFile))]);
  assert.equal(await fs.readFile(prepared.promptFile, 'utf8'), 'prepared');
});

test('unexpected files survive cleanup and a rejected warning preserves the attempt outcome', async t => {
  const { withCodexAttemptFiles } = await import('../src/lib/agents/codex/runtime/last-message.mjs');
  const fs = await import('node:fs/promises');
  const root = await mkdtemp(path.join(os.tmpdir(), 'attempt test '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logs = [];
  const file = await withCodexAttemptFiles(
    path.join(root, 'attempt'),
    async ({ promptFile }) => {
      const extra = promptFile + '.unexpected';
      await writeFile(extra, 'keep');
      return extra;
    },
    async message => {
      logs.push(message);
      throw new Error('log rejected');
    }
  );
  assert.equal(await fs.readFile(file, 'utf8'), 'keep');
  assert.equal(logs.length, 1);
});
