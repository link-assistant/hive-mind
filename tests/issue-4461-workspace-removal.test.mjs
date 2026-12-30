/** @hive-mind-test-suite default,pr-essential */
import { prepareRecoveryWorkspace, isRecoveryWorkspaceBlocked } from '../src/recovery/workspace.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findBusySolverWorkspaces, listCleanableTempEntries, reclaimSolverWorkspaces } from '../src/lib/resources/disk-guard.mjs';
import { listTempEntries, readFolderGitInfo, removePath } from '../src/lib/cli/cleanup/os.mjs';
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
  const reclaim = (remove = async () => {}) => reclaimSolverWorkspaces({ tmpRoot: root, procRoot, minIdleMs: 0, requiredMB: 100, getFreeMB: async () => 1, remove });
  const enumerate = () => listCleanableTempEntries({ roots: [root], procRoot, protectedPaths: [procRoot] });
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
  assert.equal((await reclaim()).skipped[0]?.reason, 'remove_failed');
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

test('a parent Git hook cannot redirect the recovery index or retained refs to another checkout', async t => {
  const { dir, git } = await fixture(t);
  const other = await fixture(t);
  await writeFile(join(dir, 'work'), 'staged');
  git('add', 'work');
  await writeFile(join(dir, 'work'), 'unstaged');
  const original = process.env;
  let ref;
  try {
    process.env = { ...original, GIT_DIR: join(other.dir, '.git'), GIT_WORK_TREE: other.dir, GIT_INDEX_FILE: join(other.dir, '.git/index') };
    ref = await prepareRecoveryWorkspace(dir);
  } finally {
    process.env = original;
  }
  assert.equal(other.git('for-each-ref', 'refs/hive-mind'), '');
  assert.match(ref, /^refs\/hive-mind\/recovery\//);
  assert.equal(git('show', ref + ':work'), 'unstaged');
  assert.equal(git('show', ref + '^2:work'), 'staged');
  assert.equal(git('show', ':work'), 'staged');
});

test('retention cannot advance an unrelated branch through a symbolic ref', async t => {
  const { dir, git } = await fixture(t);
  const head = git('rev-parse', 'HEAD').trim();
  const retained = 'refs/hive-mind/retained/' + head;
  git('symbolic-ref', retained, 'refs/heads/unrelated');
  await prepareRecoveryWorkspace(dir);
  assert.equal(git('for-each-ref', 'refs/heads/unrelated'), '');
  assert.equal(git('rev-parse', retained).trim(), head);
});

test('missing and changing HEAD cannot be confused with a fresh empty checkout', async t => {
  const { dir, git } = await fixture(t);
  git('symbolic-ref', 'HEAD', 'refs/heads/missing');
  await assert.rejects(prepareRecoveryWorkspace(dir), /HEAD/);
  assert.ok(isRecoveryWorkspaceBlocked(dir));
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  await assert.rejects(
    prepareRecoveryWorkspace(dir, async line => {
      if (line.includes('pre-recovery HEAD')) git('commit', '--allow-empty', '-qm', 'another writer');
    }),
    /HEAD/
  );
  assert.ok(isRecoveryWorkspaceBlocked(dir));
});

test('a temporary parent cannot hide a nested checkout or a bare repository from cleanup', async t => {
  const { dir, root, enumerate, reclaim, git } = await fixture(t);
  const bare = join(root, 'gh-issue-solver-bare');
  git('init', '--bare', '-q', bare);
  const parent = join(root, 'gh-issue-solver-parent');
  await mkdir(parent);
  await writeFile(join(dir, '.git/hive-mind-pending-evidence'), 'unpublished');
  await rename(dir, join(parent, 'nested'));
  assert.deepEqual((await reclaim()).removed, []);
  for (const path of [parent, bare]) {
    assert.ok(!(await enumerate()).remove.includes(path));
    assert.equal((await readFolderGitInfo(path)).dirty, true);
    assert.equal(await removePath(path), false);
  }
  assert.equal(await removePath(parent, { keepDirty: false }), false);
});

for (const flag of ['--assume-unchanged', '--skip-worktree']) {
  test('hidden edits survive cleanup and block incomplete checkpoints with ' + flag, async t => {
    const { dir, git, enumerate, reclaim } = await fixture(t);
    git('update-index', flag, 'work');
    await writeFile(join(dir, 'work'), 'invisible');
    assert.equal(git('status', '--porcelain'), '');
    assert.deepEqual((await reclaim()).removed, []);
    assert.ok(!(await enumerate()).remove.includes(dir));
    assert.equal(await removePath(dir), false);
    await assert.rejects(prepareRecoveryWorkspace(dir), /index flags/);
    assert.equal(await readFile(join(dir, 'work'), 'utf8'), 'invisible');
  });
}

test('idle workspace reclaim reports success only after confirmed removal', async t => {
  const { dir, reclaim } = await fixture(t);
  const result = await reclaim(path => rm(path, { recursive: true }));
  assert.deepEqual(result.removed, [dir]);
});

test('confirmation cannot be reused to delete a replacement at the same path', async t => {
  const { root, dir } = await fixture(t);
  const item = listTempEntries(root).find(entry => entry.path === dir);
  await rename(dir, dir + '-old');
  await mkdir(dir);
  assert.equal(await removePath(dir, { expected: item.identity }), false);
});

test('open descriptors, system files and launcher logs survive automatic cleanup', async t => {
  const { dir, root, enumerate, reclaim } = await fixture(t);
  await mkdir(join(root, 'start-command'));
  await mkdir(join(root, 'systemd-private-example'));
  const pid = join(root, 'proc', '42');
  await mkdir(join(pid, 'fd'), { recursive: true });
  await symlink('/', join(pid, 'cwd'));
  await symlink(join(dir, 'work'), join(pid, 'fd', '7'));
  assert.deepEqual((await enumerate()).keep.map(item => item.path).sort(), [dir, join(root, 'proc'), join(root, 'start-command'), join(root, 'systemd-private-example')]);
  assert.equal((await reclaim()).skipped[0].reason, 'process_cwd');
});

test('bulk cleanup revalidates each selected entry and verifies partial effects without retrying', async t => {
  const { dir, root, enumerate } = await fixture(t);
  const procRoot = join(root, 'proc');
  const removed = join(root, 'unused space');
  const kept = join(root, 'left behind');
  const replaced = join(root, 'replacement');
  for (const path of [removed, kept, replaced]) await writeFile(path, 'initial');
  const plan = await enumerate();
  await rename(replaced, replaced + '-old');
  await writeFile(replaced, 'new');
  await writeFile(join(dir, 'work'), 'pending');
  const { removeCleanableTempEntries } = await import('../src/lib/resources/disk-guard.mjs');
  const calls = [];
  const result = await removeCleanableTempEntries(plan, {
    procRoot,
    run: async (file, args) => {
      calls.push([file, ...args]);
      await rm(removed);
      throw Object.assign(new Error('partial'), { code: 1 });
    },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 4), ['sudo', 'rm', '-rf', '--']);
  assert.deepEqual(calls[0].slice(4).sort(), [kept, removed]);
  assert.deepEqual(result.removed, [removed]);
  assert.deepEqual(result.failed, [kept]);
  assert.deepEqual(result.skipped.sort(), [dir, replaced]);
  assert.equal(result.commandFailed, true);
});

test('a successful bulk command cannot confirm removal of a surviving path', async t => {
  const { dir, root, enumerate } = await fixture(t);
  const { removeCleanableTempEntries } = await import('../src/lib/resources/disk-guard.mjs');
  const result = await removeCleanableTempEntries(await enumerate(), { procRoot: join(root, 'proc'), run: async () => ({ stdout: '', stderr: '' }) });
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.failed, [dir]);
});
