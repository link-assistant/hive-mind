/**
 * @hive-mind-test-suite default,pr-essential
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareRecoveryWorkspace } from '../src/recovery/workspace.mjs';
import { parseSessionStatusOutput } from '../src/isolation-runner.parsers.lib.mjs';
import { classifyTaskFailure } from '../src/task-failure-signature.lib.mjs';

async function temporary(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'hm-recovery-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('recovery respects a live index writer, foreign lock types and a linked worktree index', { timeout: 10000 }, async t => {
  const dir = await temporary(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'base');
  const tree = join(dir, 'linked');
  git('worktree', 'add', '--detach', '-q', tree);
  const lock = git('-C', tree, 'rev-parse', '--path-format=absolute', '--git-path', 'index') + '.lock';
  const handle = await fs.open(lock, 'wx');
  try {
    await assert.rejects(prepareRecoveryWorkspace(tree), /holds index.lock/);
    await handle.writeFile('interrupted');
    assert.equal(await fs.readFile(lock, 'utf8'), 'interrupted');
  } finally {
    await handle.close();
  }
  await prepareRecoveryWorkspace(tree);
  await assert.rejects(fs.access(lock), { code: 'ENOENT' });
  await fs.symlink(join(dir, 'not-an-index'), lock);
  await assert.rejects(prepareRecoveryWorkspace(tree), /Unexpected lock type/);
  assert.ok((await fs.lstat(lock)).isSymbolicLink());
});

test('the incident signatures distinguish a main OOM, a generic SIGKILL and the fourth checkout failure', () => {
  const text = "2026-12-21T18:26:42.445658055Z fatal: Unable to create '/tmp/repo/.git/index.lock': File exists.";
  assert.equal(classifyTaskFailure({ exitCode: 1 }, text), 'git-index-lock');
  assert.equal(classifyTaskFailure(parseSessionStatusOutput(JSON.stringify({ exitCode: 137, options: { exitEvidence: { mainOom: true } }, cgroupMemory: { oomKills: 0 } })), 'no rollout found for thread id'), 'cgroup-oom');
  assert.notEqual(classifyTaskFailure({ exitCode: 137 }), 'cgroup-oom');
});

test('a Git writer that dies mid-index update leaves a recoverable lock', { timeout: 10000 }, async t => {
  const dir = await temporary(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'base');
  const lock = join(dir, '.git/index.lock');
  // Wait on stdin while Git itself owns the lock, without consuming memory.
  const child = spawn('git', ['update-index', '--add', '--stdin'], { cwd: dir });
  const closed = once(child, 'close');
  try {
    for (let i = 0; i < 100 && !(await fs.stat(lock).catch(() => null)); i++) await delay(10);
    await fs.access(lock);
    await assert.rejects(prepareRecoveryWorkspace(dir), /Another Git process is active/);
    await fs.access(lock);
  } finally {
    child.kill('SIGKILL');
    await closed;
  }
  await fs.access(lock);
  await prepareRecoveryWorkspace(dir);
  await assert.rejects(fs.access(lock), { code: 'ENOENT' });
  assert.equal(git('status', '--porcelain'), '');
});
