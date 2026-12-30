/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LOCKS } from 'package-manager-detector/constants';
import { LOCKFILE_AGENTS } from '../scripts/lib/check-package-manager.mjs';
import { checkSourceLayout } from '../scripts/check-source-layout.mjs';

const execute = promisify(execFile);
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'hive-ci-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('preinstall lockfile probes match the installed detector including priority', () => {
  assert.deepEqual(Object.entries(LOCKFILE_AGENTS), Object.entries(LOCKS));
});

test('the release guard catches linked inputs and cannot publish annotations from the manifest', async t => {
  const root = await fixture(t);
  const check = () => execute(process.execPath, ['scripts/check-package-manager.mjs', root]);
  const manifest = join(root, 'package.json');
  const lock = join(root, 'package-lock.json');
  await writeFile(manifest, JSON.stringify({ packageManager: 'npm@11' }));
  await writeFile(lock, '{}');
  await check();
  await symlink(lock, join(root, 'bun.lock'));
  await assert.rejects(check(), /regular file/u);
  await rm(join(root, 'bun.lock'));
  await writeFile(manifest, JSON.stringify({ packageManager: 'npm\n::warning::injected' }));
  await assert.rejects(check(), e => e.code === 1 && ![e.stdout, e.stderr].join('').includes('injected'));
  await writeFile(manifest, '{"secret-canary":');
  await assert.rejects(check(), e => e.code === 1 && !e.stderr.includes('secret-canary'));
  await rm(manifest);
  await symlink(lock, manifest);
  await assert.rejects(check(), /regular file/u);
});

test('CI refuses partial tracked lists, failed git and nonfinite line limits', async t => {
  const root = await fixture(t);
  const git = join(root, 'git');
  const check = (...args) => execute(process.execPath, [resolve('scripts/check-tracked-files.mjs'), ...args], { cwd: root, env: { PATH: root } });
  await writeFile(join(root, 'a.mjs'), '');
  await writeFile(git, "#!/bin/sh\nprintf 'a.mjs'\n", { mode: 0o700 });
  await assert.rejects(check('syntax'), /incomplete/iu);
  await writeFile(git, "#!/bin/sh\nprintf 'a.mjs\\000'\nexit 1\n");
  await assert.rejects(check('syntax'));
  await writeFile(git, "#!/bin/sh\nprintf 'a.mjs\\000'\n");
  assert.match((await check('syntax')).stdout, /Checked 1 tracked/u);
  await assert.rejects(check('lines', '1', 'Infinity'), /Expected syntax/u);
});

test('layout rejects a linked subtree instead of counting it as one source file', async t => {
  const root = await fixture(t);
  await symlink(root, join(root, 'linked'), 'dir');
  const errors = [];
  assert.equal(checkSourceLayout(root, { error: message => errors.push(message) }), false);
  assert.match(errors[0], /linked/u);
});
