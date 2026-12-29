/** @hive-mind-test-suite default */
// Issue #4050: npm refused the 249,862,346-byte main tarball (E413) because it
// Keep regression coverage for the original oversized tarballs.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { checkNpmTarballSizes, findOversizedTarballs, formatOversizedReport, NPM_TARBALL_BUDGET_BYTES } from '../scripts/check-npm-tarball-size.mjs';
const quiet = { log() {}, error() {} };

const temporary = async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-codex-packages-4050-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
};

test('the budget stays below the largest tarball npm is known to accept', () => {
  // @openai/codex@0.164.0-linux-x64 (165,142,849 bytes) was accepted; 249,862,346 was refused.
  assert.ok(NPM_TARBALL_BUDGET_BYTES < 165142849);
  assert.deepEqual(
    findOversizedTarballs([
      { filename: 'a.tgz', size: 249862346 },
      { filename: 'b.tgz', size: 1024 },
    ]),
    [{ filename: 'a.tgz', size: 249862346 }]
  );
  assert.equal(findOversizedTarballs([{ filename: 'unknown.tgz' }]).length, 1, 'an unknown size is never admitted');
});

test('an oversized tarball fails fast with an annotation naming the largest files', () => {
  const errors = [];
  const entry = {
    name: '@link-assistant/hive-mind',
    version: '2.40.1',
    size: 249862346,
    files: [
      { path: 'src/native-codex/runtime/linux-x64/codex', size: 160000000 },
      { path: 'README.md', size: 10 },
    ],
  };
  assert.equal(checkNpmTarballSizes([entry], { log() {}, error: message => errors.push(message) }), 1);
  assert.match(errors[0], /^::error title=npm tarball over the publish budget::@link-assistant\/hive-mind@2\.40\.1 is 249862346 bytes/u);
  assert.ok(errors[0].indexOf('linux-x64/codex') < errors[0].indexOf('README.md'), 'largest file first');
  assert.ok(formatOversizedReport([entry]).includes('docs/upstream-agents.md'));
  assert.equal(checkNpmTarballSizes([], { log() {}, error() {} }), 1, 'nothing to check is a failure, not a pass');
  assert.equal(checkNpmTarballSizes([{ ...entry, size: 1024 }], quiet), 0);
});

test('the CLI checks archives on disk and honours the budget override', async t => {
  const root = await temporary(t);
  const archive = path.join(root, 'big.tgz');
  await fs.writeFile(archive, Buffer.alloc(2048));
  const script = fileURLToPath(new URL('../scripts/check-npm-tarball-size.mjs', import.meta.url));
  const run = budget => spawnSync(process.execPath, [script, archive], { encoding: 'utf8', env: { ...process.env, HIVE_MIND_NPM_TARBALL_BUDGET_BYTES: budget }, timeout: 10000 });
  assert.equal(run('4096').status, 0);
  const refused = run('1024');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /::error title=npm tarball over the publish budget::/u);
  assert.notEqual(run('not-a-number').status, 0);
});

test('the size check accepts npm array output and package-name keyed output', () => {
  const script = fileURLToPath(new URL('../scripts/check-npm-tarball-size.mjs', import.meta.url));
  const metadata = { name: '@link-assistant/hive-mind', filename: 'hive-mind.tgz', size: 2048 };
  for (const output of [[metadata], { ['@link-assistant/hive-mind']: metadata }]) {
    const run = budget => spawnSync(process.execPath, [script, '--stdin'], { input: JSON.stringify(output), encoding: 'utf8', env: { ...process.env, HIVE_MIND_NPM_TARBALL_BUDGET_BYTES: budget }, timeout: 10000 });
    assert.equal(run('4096').status, 0);
    const rejected = run('1024');
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /is 2048 bytes/u);
  }
});
