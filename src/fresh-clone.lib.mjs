import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { retryGitHubOperation } from './github-operation-retry.lib.mjs';

// Only remove partial files when we started with an empty destination. This
// matters for --working-directory and for plugin caches reused between runs.
export async function assertEmptyCloneTarget(directory) {
  await mkdir(directory, { recursive: true });
  if ((await readdir(directory)).length) throw new Error(`Cannot clone into non-empty directory: ${directory}`);
}

export async function emptyCloneTarget(directory) {
  for (const entry of await readdir(directory)) await rm(join(directory, entry), { recursive: true, force: true });
}

// Disposable checkouts (including bare repositories) do not need solve's
// worktree setup. They still need a clean target on each transport retry.
export async function retryFreshClone(directory, clone, options = {}) {
  await assertEmptyCloneTarget(directory);
  return retryGitHubOperation(clone, {
    label: 'clone',
    noun: 'git',
    retryTruncatedReply: true,
    ...options,
    beforeRetry: async () => {
      // Git sometimes removes the target itself on failure.
      await mkdir(directory, { recursive: true });
      await emptyCloneTarget(directory);
    },
  });
}
