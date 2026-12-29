/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { $ } from 'command-stream';
import { commitUncommittedChangesOnCriticalError, describePreservedWork } from '../src/lib/git/critical-error-commit.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const options = { branchName: 'task', $, log: async () => {} };
async function nested(t) {
  const root = await mkdtemp(join(tmpdir(), 'hive-sub-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let child = null;
  for (const name of ['leaf', 'middle', 'parent']) {
    const remote = join(root, name + '.git');
    git(root, 'init', '--bare', '-b', 'task', remote);
    git(root, 'init', '-b', 'task', name);
    const cwd = join(root, name);
    git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'base');
    if (child) {
      git(cwd, 'submodule', 'add', child, 'a module');
      git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-m', 'module');
    }
    git(cwd, 'remote', 'add', 'origin', remote);
    git(cwd, 'push', '-u', 'origin', 'task');
    child = remote;
  }
  const tempDir = join(root, 'parent');
  git(tempDir, 'submodule', 'update', '--init', '--recursive');
  const middle = join(tempDir, 'a module'),
    leaf = join(middle, 'a module');
  for (const dir of [tempDir, middle, leaf]) {
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'user.email', 'test@example.org');
    await writeFile(join(dir, 'saved'), 'changes');
  }
  return { root, tempDir, leaf, middle };
}
test('recover nested working trees from the inside out without moving child HEADs', async t => {
  const { root, tempDir, leaf } = await nested(t);
  const original = git(leaf, 'rev-parse', 'HEAD');
  const result = await commitUncommittedChangesOnCriticalError({ ...options, tempDir });
  assert.equal(result.pushed, true);
  const tip = (name, ref) => git(join(root, name + '.git'), 'rev-parse', ref);
  const getChild = (name, ref) => tip(name, ref + ':a module');
  assert.equal(getChild('parent', 'task'), tip('middle', 'recovery/task'));
  assert.equal(getChild('middle', 'recovery/task'), tip('leaf', 'recovery/task'));
  assert.equal(git(join(root, 'leaf.git'), 'show', 'recovery/task:saved'), 'changes');
  assert.equal(git(leaf, 'rev-parse', 'HEAD'), original);
});
test('failed leaf push keeps local work and blocks publication up the tree', async t => {
  const { root, tempDir, leaf } = await nested(t);
  const original = git(tempDir, 'rev-parse', 'HEAD');
  git(join(root, 'leaf.git'), 'config', 'receive.denyNonFastForwards', 'true');
  git(join(root, 'leaf.git'), 'update-ref', 'refs/heads/recovery/task', git(leaf, 'rev-parse', 'HEAD'));
  await writeFile(join(root, 'leaf.git', 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const result = await commitUncommittedChangesOnCriticalError({ ...options, tempDir });
  assert.equal(result.pushed, false);
  assert.match(describePreservedWork(result), /a module\/a module/);
  assert.equal(git(leaf, 'show', 'recovery/task:saved'), 'changes');
  assert.equal(git(join(root, 'parent.git'), 'rev-parse', 'task'), original);
});
test('report nested files and prevent a fork-only pointer from becoming ready', async t => {
  const { tempDir, leaf, root } = await nested(t);
  const { submoduleStatus } = await import('../src/lib/git/submodules.mjs');
  const { ensurePullRequestIsReady } = await import('../src/lib/github/pulls/pr-draft-state.mjs');
  assert.ok((await submoduleStatus({ tempDir, $ })).some(row => row.includes('a module/a module/saved')));
  for (const dir of [tempDir, join(tempDir, 'a module'), leaf]) await rm(join(dir, 'saved'));
  assert.deepEqual(await submoduleStatus({ tempDir, $, verify: true }), []);
  git(leaf, 'remote', 'set-url', 'origin', join(root, 'fork.git'));
  const state = await ensurePullRequestIsReady({ ...options, tempDir, owner: 'example', repo: 'repo', prNumber: 1 });
  assert.equal(state.reason, 'submodule_unverified');
  assert.match(state.error, /a module\/a module/);
});
