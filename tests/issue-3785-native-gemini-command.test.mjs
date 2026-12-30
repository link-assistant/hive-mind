/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyNativeGeminiCommand } from '../src/lib/agents/native/native-gemini-command.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-gemini-command-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'upstream');
  const bin = path.join(root, 'bin');
  await fs.mkdir(path.join(source, 'bundle'), { recursive: true });
  await fs.mkdir(bin);
  const ran = path.join(root, 'unexpected-execution');
  const entrypoint = path.join(source, 'bundle/gemini.js');
  await fs.writeFile(entrypoint, `#!/bin/sh\ntouch '${ran}'\necho 0.65.0\n`, { mode: 0o700 });
  const command = path.join(bin, 'gemini');
  await fs.symlink(entrypoint, command);
  return { root, source, command, entrypoint, ran, searchPath: bin };
}

test('a stock command reporting the pinned version cannot pass native package admission', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await assert.rejects(verifyNativeGeminiCommand(f), /native Gemini command could not be verified/u);
  await assert.rejects(fs.stat(f.ran), { code: 'ENOENT' });
  assert.equal(await fs.realpath(f.command), f.entrypoint);
});

test('PATH selection admits no unverified command and executes no version probe', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await assert.rejects(verifyNativeGeminiCommand({ command: 'gemini', searchPath: f.searchPath }), /execution were refused/u);
  await assert.rejects(fs.stat(f.ran), { code: 'ENOENT' });
});

import { locateNativeCommand } from '../src/lib/agents/native/native-agent-command.mjs';

test('native command lookup skips directories but preserves execution denial and the selected bin link', async t => {
  const f = await fixture(t);
  const shadow = path.join(f.root, 'command directory');
  await fs.mkdir(path.join(shadow, 'gemini'), { recursive: true });
  assert.equal(await locateNativeCommand('gemini', [shadow, f.searchPath].join(path.delimiter)), f.command);
  await assert.rejects(locateNativeCommand(path.join(shadow, 'gemini'), f.searchPath), { code: 'EACCES' });
  await fs.chmod(f.entrypoint, 0o600);
  await assert.rejects(locateNativeCommand('gemini', f.searchPath), { code: 'EACCES' });
  await assert.rejects(fs.stat(f.ran), { code: 'ENOENT' });
});
