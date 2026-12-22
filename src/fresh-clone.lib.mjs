import { mkdir, readdir, rename, mkdtemp, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { retryGitHubOperation } from './github-operation-retry.lib.mjs';

// Never start a transfer over files that were already present. This
// matters for --working-directory and for plugin caches reused between runs.
export async function assertEmptyCloneTarget(directory) {
  await mkdir(directory, { recursive: true });
  if ((await lstat(directory)).isSymbolicLink()) throw new Error(`Cannot clone into symlink: ${directory}`);
  if ((await readdir(directory)).length) throw new Error(`Cannot clone into non-empty directory: ${directory}`);
}

// A failed solver checkout may already contain files or commits. Move the
// whole tree on the same filesystem, outside subsequent cleanup of the target.
// A failed move is terminal. Never delete or overwrite the remaining files.
export async function preservePartialClone(directory, log = console.warn) {
  await mkdir(directory, { recursive: true });
  if ((await lstat(directory)).isSymbolicLink()) throw new Error(`Clone target became a symlink: ${directory}`);
  if (!(await readdir(directory)).length) return false;
  const container = await mkdtemp(resolve(directory) + '.partial-');
  const saved = join(container, 'checkout');
  await rename(directory, saved);
  await log(`⚠️ Partial clone kept for inspection at ${saved}`);
  await mkdir(directory);
  return true;
}

// Disposable checkouts (including bare repositories) do not need solve's
// worktree setup. They still need a clean target on each transport retry.
export async function retryFreshClone(directory, clone, options = {}) {
  let started = false;
  return retryGitHubOperation(
    async () => {
      started = false;
      await assertEmptyCloneTarget(directory);
      started = true;
      return clone();
    },
    {
      label: 'clone',
      noun: 'git',
      retryTruncatedReply: true,
      ...options,
      afterAttempt: async info => {
        if (started && info.failed) await preservePartialClone(directory, options.log);
        await options.afterAttempt?.(info);
      },
    }
  );
}
