// Common precondition for automatic checkout removal. A clean worktree can
// still own local branches, recovery checkpoints, stashes or a detached tip.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { evidencePending } from '../github/logs/retention.mjs';
import { isRecoveryWorkspaceBlocked } from '../../recovery/workspace.mjs';

const run = promisify(execFile);
const unavailable = 'cannot verify checkout preservation';
const missing = error => {
  if (error.code === 'ENOENT') return null;
  throw error;
};

async function checkRepository(root, metadata) {
  if (!metadata.isDirectory() || (process.getuid && metadata.uid !== process.getuid())) return unavailable;
  if (await evidencePending(root)) return 'publication evidence pending';
  const gitRoot = join(root, '.git');
  const entries = await fs.readdir(gitRoot);
  if (entries.some(name => name.endsWith('.lock') || ['worktrees', 'rebase-apply', 'rebase-merge', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'modules'].includes(name))) return 'active or linked Git state';
  // A parent running a commit hook can pass its own index, gitdir and
  // worktree in the environment. Only examine this candidate.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const options = { cwd: root, env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' }, timeout: 15000, maxBuffer: 256 * 1024 };
  const read = async (file, args) => {
    const { stdout, stderr } = await run(file, args, options);
    if (stderr) throw new Error(unavailable);
    return stdout;
  };
  const git = (...args) => read('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args]);
  if ((await git('rev-parse', '--show-toplevel')).trimEnd() !== (await fs.realpath(root))) return unavailable;
  if (await git('status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none')) return 'uncommitted changes';
  // Include ignored subdirectories. An independent checkout under a build
  // directory need not appear in the parent's status.
  if (await read('find', ['.', '-path', './.git', '-prune', '-o', '-name', '.git', '-print', '-quit'])) return 'nested checkout';
  const head = await git('rev-parse', '--verify', '--quiet', 'HEAD').catch(async error => {
    // git init with no commits or files is disposable after a failed clone.
    if (error.code !== 1 || (await fs.readdir(root)).length !== 1 || (await git('for-each-ref', '--count=1', '--format=%(refname)'))) throw error;
    return '';
  });
  if (head && (await git('rev-list', '--max-count=1', 'HEAD', '--all', '--not', '--remotes', '--'))) return 'commits outside remote-tracking history';
  if ((await evidencePending(root)) || (await fs.lstat(join(gitRoot, 'index.lock')).catch(missing))) return unavailable;
  return null;
}

export async function workspaceRemovalBlocker(root, { fileSystem = fs, requireCheckout = false } = {}) {
  try {
    if (isRecoveryWorkspaceBlocked(root)) return 'blocked recovery';
    const metadata = await fileSystem.lstat(join(root, '.git')).catch(async error => {
      if (error.code === 'ENOTDIR' && !requireCheckout && (await fileSystem.lstat(root)).isFile()) return null;
      return missing(error);
    });
    if (!metadata) return requireCheckout ? unavailable : null;
    const initial = await fileSystem.lstat(root);
    if (!initial.isDirectory() || (process.getuid && initial.uid !== process.getuid())) return unavailable;
    const reason = await checkRepository(root, metadata);
    if (reason) return reason;
    const current = await fileSystem.lstat(root);
    if (initial.dev !== current.dev || initial.ino !== current.ino || initial.ctimeMs !== current.ctimeMs) return unavailable;
    return null;
  } catch (error) {
    return unavailable + (typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? ' (' + error.code + ')' : '');
  }
}
