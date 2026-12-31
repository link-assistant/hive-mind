/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { withTimeout } from '../src/lib/cli/hive/bootstrap.mjs';
import { resolveYargsFactory } from '../src/lib/cli/yargs-factory.mjs';

const run = promisify(execFile);
test('importing Hive from a similarly named CLI never consumes the caller flags', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hive-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'hive-helper.mjs');
  await writeFile(entry, 'import ' + JSON.stringify(new URL('../src/cli/hive.mjs', import.meta.url).href) + '; console.log("caller ready")');
  const { stdout } = await run(process.execPath, [entry, '--version']);
  assert.equal(stdout.trim(), 'caller ready');
  const bin = join(root, 'hive');
  await symlink(resolve('src/cli/hive.mjs'), bin);
  assert.match((await run(process.execPath, [bin, '--version'])).stdout, /\d+\.\d+\.\d+/);
});
test('CLI dependency admission surfaces parser errors, timeouts and original failures', async () => {
  const factory = () => {};
  assert.equal(resolveYargsFactory({ default: factory }), factory);
  assert.equal(resolveYargsFactory(Object.assign(factory, { getInternalMethods: () => {}, default: () => {} })), factory);
  assert.throws(() => resolveYargsFactory({}), /Unable to resolve/);
  assert.equal(await withTimeout(Promise.resolve('ok'), 100, 'read'), 'ok');
  await assert.rejects(withTimeout(Promise.reject(new Error('unavailable')), 100, 'read'), /unavailable/);
  await assert.rejects(withTimeout(new Promise(() => {}), 1, 'read'), /read.*timed out/);
});
test('requirements reject rounded identifiers without invoking gh', async () => {
  for (const args of [
    ['9007199254740993', '1'],
    ['2', '9007199254740993'],
  ]) {
    await assert.rejects(run(process.execPath, ['src/issue-requirements-snapshot.mjs', 'a/b', ...args], { env: { PATH: '' } }), error => error.code === 1 && error.stderr.includes('Usage:'));
  }
});
test('standalone tools finish printing help before exiting and propagate invalid arguments', async () => {
  for (const cli of ['hive-screens', 'hive-models', 'close-linked-issues']) {
    const path = 'src/cli/' + cli + '.mjs';
    assert.match((await run(process.execPath, [path, '--help'])).stdout, new RegExp(cli));
    await assert.rejects(run(process.execPath, [path, '--nonexistent-option']), error => error.code > 0);
  }
});
