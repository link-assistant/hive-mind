/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyNativeCodexCommand } from '../src/lib/agents/native/native-codex-command.mjs';
import { getInstalledCodexStockManifest } from '../src/lib/agents/codex/installed-stock.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-codex-command-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, '@openai/codex');
  const bin = path.join(root, 'bin');
  await fs.mkdir(path.join(source, 'bin'), { recursive: true });
  await fs.mkdir(bin);
  await fs.writeFile(path.join(source, 'package.json'), '{"name":"@openai/codex","version":"0.172.0"}\n');
  const ran = path.join(root, 'unexpected-execution');
  const entrypoint = path.join(source, 'bin/codex.js');
  await fs.writeFile(entrypoint, `#!/bin/sh\ntouch '${ran}'\necho 'codex-cli 0.172.0'\n`, { mode: 0o700 });
  const command = path.join(bin, 'codex');
  await fs.symlink(entrypoint, command);
  return { root, source, command, entrypoint, ran, searchPath: bin };
}

test('stock catalog cache checks package.json beside the installed launcher directory', async t => {
  const f = await fixture(t);
  const stat = t.mock.method(fs, 'stat');
  // The incomplete package is rejected before running the probe.
  await assert.rejects(getInstalledCodexStockManifest({ BUN_INSTALL: f.root, PATH: f.searchPath }), /could not be verified/u);
  const manifest = path.join(await fs.realpath(f.source), 'package.json');
  assert.ok(stat.mock.calls.some(call => call.arguments[0] === manifest && call.arguments[1]?.bigint));
  await assert.rejects(fs.access(f.ran), { code: 'ENOENT' });
});

test('a stock version label cannot admit the selected native command', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await assert.rejects(verifyNativeCodexCommand(f), /migrate/u);
  await assert.rejects(fs.access(f.ran), { code: 'ENOENT' });
});
