import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { prepareStorageDirectory } from '../storage-directory.lib.mjs';
import { acquireFileLock } from '../shared-auth-refresh-lock.lib.mjs';

export const solveLockDirectory = (home = homedir()) => join(home, '.hive-mind', 'state', 'solve-locks');

export async function solveLockMount(home) {
  const source = solveLockDirectory(home);
  await prepareStorageDirectory(source);
  return { source, target: '/home/box/.solve-locks' };
}

// Keep an open description for the lifetime of solve. SIGKILL closes it too.
const held = new Set();
export async function claimPullRequest({ owner, repo, prNumber, directory = process.env.HIVE_MIND_SOLVE_LOCKS || solveLockDirectory() }) {
  if (process.platform !== 'linux' || !prNumber) return;
  const key = (owner + '/' + repo + '#' + prNumber).toLowerCase();
  const lockName = createHash('sha256').update(key).digest('hex');
  await prepareStorageDirectory(directory);
  try {
    const { handle } = await acquireFileLock({ directory, lockName, waitMs: 2000, nonblocking: true });
    held.add(handle);
    return async () => {
      held.delete(handle);
      await handle.close();
    };
  } catch (error) {
    throw new Error('Cannot claim ' + key + '. Another solve may already hold this pull request or its lock is unavailable.', { cause: error });
  }
}

export function sameTaskActive(info, others) {
  const urls = record => [record.url, record.resolvedPullRequestUrl, record.urlContext?.normalized].filter(Boolean).map(url => url.toLowerCase().split(/[?#]/)[0].replace(/\/$/, ''));
  const targets = new Set(urls(info));
  return [...(typeof others === 'function' ? others() : others)].some(other => other !== info && !other.completionNotifiedAt && !other.retainedForResume && urls(other).some(url => targets.has(url)));
}

export async function recoveryBlocked({ sessionName, sessionInfo, runner, others = [] }) {
  if (sameTaskActive(sessionInfo, others)) return 'another session is tracking this URL';
  if (sessionInfo.isolationBackend !== 'docker' || !runner.listRunningDockerNames) return null;
  const names = [sessionName, sessionInfo.sessionId, sessionInfo.containerName, sessionInfo.dockerContainerName, sessionInfo.rootSessionName, ...(sessionInfo.sessionNameHistory || [])].filter(Boolean);
  const roots = new Set(names.map(name => name.replace(/(?:-resume-\d+)+$/, '')));
  const live = await runner.listRunningDockerNames();
  if (!live) return 'could not verify whether another container is running';
  const match = live.find(name => roots.has(name.replace(/(?:-resume-\d+)+$/, '')));
  return match ? 'container ' + match + ' is still active' : null;
}
