/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findBusySolverWorkspaces, listCleanableTempEntries, reclaimSolverWorkspaces } from '../src/lib/resources/disk-guard.mjs';
import { readFolderGitInfo, removePath } from '../src/lib/cli/cleanup/os.mjs';
import { cleanupTempDirectory } from '../src/lib/cli/solve/cleanup.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'checkout space-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'gh-issue-solver-123');
  const procRoot = join(root, 'proc');
  await mkdir(procRoot);
  await mkdir(dir);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  await writeFile(join(dir, 'work'), 'original');
  await writeFile(join(dir, '.gitignore'), 'ignored/\n');
  git('add', '.');
  git('commit', '-qm', 'original');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const reclaim = () => reclaimSolverWorkspaces({ tmpRoot: root, procRoot, minIdleMs: 0, requiredMB: 100, getFreeMB: async () => 1, remove: async () => {} });
  const enumerate = () => listCleanableTempEntries({ roots: [root], procRoot });
  return { dir, git, reclaim, enumerate, root };
}

test('an inaccessible process cwd cannot prove workspace idleness', async () => {
  const workspaces = [{ path: '/tmp/gh-issue-solver-123' }];
  for (const code of ['EPERM', 'ENOENT']) {
    const busy = await findBusySolverWorkspaces({
      workspaces,
      fileSystem: {
        readdir: async () => ['123'],
        readlink: async () => {
          throw Object.assign(new Error('unknown'), { code });
        },
      },
    });
    assert.equal(busy.size, code === 'EPERM' ? 1 : 0);
  }
});
test('disk pressure and bulk cleanup retain local changes, nested repositories, pending evidence and uncertain Git reads', async t => {
  const { dir, git, reclaim, enumerate } = await fixture(t);
  assert.deepEqual((await reclaim()).removed, [dir]);
  assert.ok((await enumerate()).remove.includes(dir));
  for (const file of ['untracked', '.git/index.lock', '.git/hive-mind-pending-evidence', 'ignored/.git']) {
    await mkdir(join(dir, 'ignored'), { recursive: true });
    const marker = join(dir, file);
    await writeFile(marker, 'local');
    assert.deepEqual((await reclaim()).removed, [], file);
    assert.ok(!(await enumerate()).remove.includes(dir), file);
    assert.equal((await readFolderGitInfo(dir)).dirty, true, file);
    await rm(marker);
  }
  git('checkout', '--detach', '-q');
  git('commit', '--allow-empty', '-qm', 'not pushed');
  assert.deepEqual((await reclaim()).removed, []);
  assert.equal((await readFolderGitInfo(dir)).dirty, true);
  git('update-ref', 'refs/hive-mind/retained/local', 'HEAD');
  git('checkout', 'main', '-q');
  assert.deepEqual((await reclaim()).removed, []);
  git('update-ref', '-d', 'refs/hive-mind/retained/local');
  await writeFile(join(dir, '.git/index'), 'broken');
  assert.deepEqual((await reclaim()).removed, []);
  assert.equal((await readFolderGitInfo(dir)).dirty, true);
});
test('auto-cleanup preserves a dirty checkout without a shutdown marker', async t => {
  const { dir, root } = await fixture(t);
  await writeFile(join(dir, 'work'), 'pending');
  await cleanupTempDirectory(dir, { autoCleanup: true }, false, { pauseMarkerPath: join(root, 'absent') });
  assert.equal(await readFile(join(dir, 'work'), 'utf8'), 'pending');
});
test('a failed shutdown marker probe never authorizes auto-cleanup', async t => {
  const { dir } = await fixture(t);
  await cleanupTempDirectory(dir, { autoCleanup: true }, false, { pauseMarkerPath: join(dir, 'work', 'marker') });
  assert.equal(await readFile(join(dir, 'work'), 'utf8'), 'original');
});
test('cleanup rechecks the checkout after confirmation and honors the explicit dirty override except for retained publications', async t => {
  const { dir } = await fixture(t);
  assert.equal((await readFolderGitInfo(dir)).dirty, false);
  await writeFile(join(dir, 'work'), 'changed');
  assert.equal(await removePath(dir), false);
  const marker = join(dir, '.git/hive-mind-pending-evidence');
  await mkdir(marker);
  assert.equal(await removePath(dir, { keepDirty: false }), false);
  await rm(marker, { recursive: true });
  assert.equal(await removePath(dir, { keepDirty: false }), true);
});
