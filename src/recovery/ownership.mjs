import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export const solveLockDirectory = (home = homedir()) => join(home, '.hive-mind', 'state', 'solve-locks');

export async function solveLockMount(home) {
  const source = solveLockDirectory(home);
  await prepareStorageDirectory(source);
  return { source, target: '/home/box/.solve-locks' };
}

// Keep an open description for the lifetime of solve. SIGKILL closes it too.
const held = new Set();
// The rate-limit parent has finished working and only waits for its successor.
// Release before spawn so the child must take the same lock as any other solve.
export async function releaseBeforeAutoContinue() {
  for (const handle of held) {
    await handle.close();
    held.delete(handle);
  }
}

export async function claimPullRequest({ owner, repo, prNumber, directory = process.env.HIVE_MIND_SOLVE_LOCKS || solveLockDirectory() }) {
  if (process.platform !== 'linux' || !prNumber) return;
  const key = (owner + '/' + repo + '#' + prNumber).toLowerCase();
  const lockName = createHash('sha256').update(key).digest('hex');
  await prepareStorageDirectory(directory);
  let handle;
  try {
    // flock locks the open file description shared with the short-lived child.
    // Never unlink the inode, including on normal shutdown.
    handle = await open(join(directory, lockName), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    const file = await handle.stat();
    if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid() || file.mode & 0o077) throw new Error('Unsafe solve lock');
    const lock = spawn('flock', ['-n', '-x', '3'], { env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'ignore', 'ignore', handle.fd] });
    const code = await new Promise((resolve, reject) => {
      lock.once('error', reject);
      lock.once('close', resolve);
    });
    if (code !== 0) throw new Error('Busy solve lock');
    held.add(handle);
    return async () => {
      held.delete(handle);
      await handle.close();
    };
  } catch (error) {
    await handle?.close();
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
