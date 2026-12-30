// Common precondition for automatic checkout removal. A clean worktree can
// still own local branches, recovery checkpoints, stashes or a detached tip.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { evidencePending } from '../github/logs/retention.mjs';
import { assertVisibleIndex, isRecoveryWorkspaceBlocked, workspaceGitEnvironment } from '../../recovery/workspace.mjs';

const run = promisify(execFile);
const unavailable = 'cannot verify checkout preservation';
const missing = error => {
  if (error.code === 'ENOENT') return null;
  throw error;
};

// A temporary parent may contain independent clones, including inside
// ignored folders. A bare repository has HEAD and objects but no .git.
// Skip only the metadata being inspected separately for this root.
async function containsRepository(root, checkout) {
  const prune = checkout ? ['-path', './.git', '-prune', '-o'] : [];
  const { stdout, stderr } = await run('find', ['.', ...prune, '(', '-name', '.git', '-o', '-name', 'HEAD', '-o', '-name', 'hive-mind-pending-evidence', '-o', '-name', 'hive-mind-publication-check', ')', '-print0'], { cwd: root, timeout: 15000, maxBuffer: 256 * 1024 });
  if (stderr) throw new Error(unavailable);
  for (const item of stdout.split('\0')) {
    if (!item) continue;
    if (!item.endsWith('/HEAD') || (await fs.lstat(join(root, dirname(item), 'objects')).catch(missing))) return true;
  }
  return false;
}

async function checkRepository(root, metadata) {
  if (!metadata.isDirectory() || (process.getuid && metadata.uid !== process.getuid())) return unavailable;
  if (await evidencePending(root)) return 'publication evidence pending';
  const gitRoot = join(root, '.git');
  const entries = await fs.readdir(gitRoot);
  if (entries.some(name => name.endsWith('.lock') || ['worktrees', 'rebase-apply', 'rebase-merge', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'modules'].includes(name))) return 'active or linked Git state';
  const options = { cwd: root, env: workspaceGitEnvironment(), timeout: 15000, maxBuffer: 256 * 1024 };
  const read = async (file, args) => {
    const { stdout, stderr } = await run(file, args, options);
    if (stderr) throw new Error(unavailable);
    return stdout;
  };
  const git = (...args) => read('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args]);
  if ((await git('rev-parse', '--show-toplevel')).trimEnd() !== (await fs.realpath(root))) return unavailable;
  await assertVisibleIndex(root);
  if (await git('status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none')) return 'uncommitted changes';
  const head = await git('rev-parse', '--verify', '--quiet', 'HEAD').catch(async error => {
    // git init with no commits or files is disposable after a failed clone.
    if (error.code !== 1 || (await fs.readdir(root)).length !== 1 || (await git('for-each-ref', '--count=1', '--format=%(refname)'))) throw error;
    return '';
  });
  if (head && (await git('rev-list', '--max-count=1', 'HEAD', '--all', '--not', '--remotes', '--'))) return 'commits outside remote-tracking history';
  if ((await evidencePending(root)) || (await fs.lstat(join(gitRoot, 'index.lock')).catch(missing))) return unavailable;
  return null;
}

export async function workspaceRemovalBlocker(root, { fileSystem = fs, requireCheckout = false, keepDirty = true } = {}) {
  try {
    if (isRecoveryWorkspaceBlocked(root)) return 'blocked recovery';
    const metadata = await fileSystem.lstat(join(root, '.git')).catch(async error => {
      if (error.code === 'ENOTDIR' && !requireCheckout && (await fileSystem.lstat(root)).isFile()) return null;
      return missing(error);
    });
    if (!metadata && requireCheckout && keepDirty) return unavailable;
    const initial = await fileSystem.lstat(root).catch(missing);
    if (!initial) return unavailable;
    if (!initial.isDirectory()) return !requireCheckout && initial.isFile() ? null : unavailable;
    if (process.getuid && initial.uid !== process.getuid()) return unavailable;
    if ((metadata || (await fileSystem.readdir(root)).length) && (await containsRepository(root, Boolean(metadata)))) return 'nested checkout or retained evidence';
    if (metadata && keepDirty) {
      const reason = await checkRepository(root, metadata);
      if (reason) return reason;
    }
    const current = await fileSystem.lstat(root);
    if (!sameEntry(initial, current)) return unavailable;
    return null;
  } catch (error) {
    return unavailable + (typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? ' (' + error.code + ')' : '');
  }
}

export function sameEntry(expected, current) {
  return expected?.dev === current.dev && expected.ino === current.ino && expected.ctimeMs === current.ctimeMs;
}

export async function verifyRemoval(path, fileSystem = fs) {
  if (await fileSystem.lstat(path).catch(missing)) throw new Error('Entry still present after removal');
}
