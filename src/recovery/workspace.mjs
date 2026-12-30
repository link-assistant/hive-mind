import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { copyFile, lstat, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const missing = error => {
  if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
  return null;
};

// Git can close the descriptor while retaining the lock (e.g. during hooks).
// Check for Git as well as open handles, including non-Git index writers.
// Never infer that a lock is abandoned just from its age or an empty file.
async function assertIdle(lock) {
  if (process.platform !== 'linux') throw new Error('Cannot verify index.lock ownership without Linux procfs');
  let restricted = false;
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    const base = join('/proc', pid);
    const status = await readFile(join(base, 'status'), 'utf8').catch(missing);
    if (!status || /^State:\s+Z/m.test(status)) continue;
    const command = /^Name:\s+(.*)$/m.exec(status)?.[1] || '';
    if (/^(?:git(?:-|$)|scalar$)/.test(command.trim())) throw new Error(`Another Git process is active (PID ${pid})`);
    const processInfo = await fs.stat(base).catch(missing);
    if (processInfo?.uid !== lock.uid) continue;
    const descriptors = join(base, 'fd');
    try {
      for (const fd of (await readdir(descriptors).catch(missing)) || []) {
        const file = await fs.stat(join(descriptors, fd)).catch(missing);
        if (file?.dev === lock.dev && file.ino === lock.ino) throw new Error(`Another process holds index.lock (PID ${pid})`);
      }
    } catch (error) {
      if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
      restricted = true;
    }
  }
  return restricted;
}

async function clearAbandonedLock(index, log) {
  const path = index + '.lock';
  const lock = await lstat(path).catch(missing);
  if (!lock) return;
  await log(`Checking ${path} (inode ${lock.ino}, ${lock.size} bytes, modified ${lock.mtime.toISOString()})`, { verbose: true });
  try {
    if (!lock.isFile() || lock.nlink !== 1 || lock.uid !== process.getuid?.()) throw new Error('Unexpected lock type or owner');
    const restricted = await assertIdle(lock);
    await delay(250);
    const needsLease = (await assertIdle(lock)) || restricted;
    const current = await lstat(path).catch(missing);
    if (!current) return;
    if (current.dev !== lock.dev || current.ino !== lock.ino || current.ctimeMs !== lock.ctimeMs || current.size !== lock.size) throw new Error('The lock changed during inspection');
    // Keep even an interrupted index write available for manual recovery.
    const backup = index + '.interrupted-' + randomUUID();
    if (needsLease) {
      // Some runners restrict /proc/PID/fd even for the same UID. Never
      // assume an unreadable handle is unrelated. Ask the kernel instead.
      await log('Restricted process descriptors. Verifying exclusive access to index.lock with a Linux file lease.', { verbose: true });
      await run('python3', ['-I', '-S', fileURLToPath(new URL('./quarantine.py', import.meta.url)), path, backup, String(lock.dev), String(lock.ino)]);
    } else await rename(path, backup);
    await log(`⚠️ Moved stale Git index.lock to ${backup}.`);
  } catch (error) {
    throw new Error(`Recovery blocked by ${path}. ${error.message}. Check for an active Git writer before resuming.`, { cause: error });
  }
}

// In-process retries already registered this checkout for exit-time commits
// and cleanup. Suspend both until a preflight succeeds, including on signals.
const blockedWorkspaces = new Set();
export const isRecoveryWorkspaceBlocked = cwd => typeof cwd === 'string' && blockedWorkspaces.has(resolve(cwd));

export async function prepareRecoveryWorkspace(cwd, log = async () => {}) {
  const directory = resolve(cwd);
  blockedWorkspaces.add(directory);
  const ref = await checkpointWorkspace(directory, log);
  blockedWorkspaces.delete(directory);
  return ref;
}

// A parent Git hook can export its own index, worktree, object store and
// config. Neither a read nor a checkpoint may use the parent's repository.
export function workspaceGitEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
}

// Git status and add can both silently omit local edits marked
// assume-unchanged (lower case) or skip-worktree (S). Read just the
// flags, retaining no paths even for a very large index.
export async function assertVisibleIndex(cwd) {
  const child = spawn('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-v', '-z'], { cwd, env: workspaceGitEnvironment(), stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 });
  let atFlag = true;
  let hidden = false;
  let warning = false;
  child.stderr.on('data', () => {
    warning = true;
  });
  child.stdout.on('data', bytes => {
    let offset = 0;
    while (offset < bytes.length) {
      if (atFlag && bytes[offset] !== 72) hidden = true; // H = normal cached entry
      const end = bytes.indexOf(0, offset);
      atFlag = end !== -1;
      if (!atFlag) break;
      offset = end + 1;
    }
  });
  await new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0 || warning || !atFlag || hidden) reject(new Error('Cannot verify all working files due to Git index flags or an incomplete index read'));
      else resolveExit();
    });
  });
}

async function readHead(git, cwd) {
  try {
    return await git('rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
  } catch (error) {
    if (error.code !== 1) throw error;
    // Only an empty, newly initialized checkout may have an unborn HEAD.
    if ((await readdir(cwd)).length !== 1 || !(await git('symbolic-ref', '-q', 'HEAD')).startsWith('refs/heads/') || (await git('for-each-ref', '--count=1', '--format=%(refname)'))) throw new Error('Recovery blocked by missing HEAD', { cause: error });
    return null;
  }
}

async function retain(git, ref, sha) {
  await git('update-ref', '--no-deref', ref, sha);
  if ((await git('rev-parse', '--verify', ref + '^{commit}')) !== sha) throw new Error('Recovery checkpoint changed during verification');
}

// Checkpoint both trees locally, without moving HEAD, pushing a branch, or
// clearing edits even briefly. A second kill must never strand work in a stash.
async function checkpointWorkspace(cwd, log) {
  const env = workspaceGitEnvironment();
  const git = async (...args) => {
    const { stdout, stderr } = await run('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env });
    if (stderr && args[0] === 'for-each-ref') throw new Error('Cannot verify recovery refs');
    return stdout.replace(/\n$/, '');
  };
  // An empty clone target can resolve to its parent. Never touch the
  // parent's index lock or write a checkpoint into that repository.
  if ((await git('rev-parse', '--show-prefix')) || (await git('rev-parse', '--show-toplevel')) !== (await fs.realpath(cwd))) throw new Error('Recovery blocked by an incomplete clone. The requested directory is not the worktree root.');
  const index = await git('rev-parse', '--path-format=absolute', '--git-path', 'index');
  await clearAbandonedLock(index, log);
  // A clean tree can still contain unpublished commits. Pin the exact tip
  // before repository setup can move it, including kills between samples.
  const head = await readHead(git, cwd);
  const confirmHead = async () => {
    if (head !== (await readHead(git, cwd))) throw new Error('Recovery blocked because HEAD changed');
  };
  if (head) {
    await retain(git, 'refs/hive-mind/retained/' + head, head);
    await log('Preserved pre-recovery HEAD at refs/hive-mind/retained/' + head, { verbose: true });
  }
  await assertVisibleIndex(cwd);
  if (!(await git('status', '--porcelain', '--untracked-files=normal'))) {
    await confirmHead();
    return null;
  }
  const id = randomUUID();
  const ref = 'refs/hive-mind/recovery/' + id;
  const temporary = index + '.recovery-' + id;
  const commit = async (tree, ...parents) => git('-c', 'user.name=Hive Mind', '-c', 'user.email=hive-mind@localhost', 'commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', 'Preserve interrupted session before recovery');
  try {
    if (!head) throw new Error('Recovery blocked by missing HEAD');
    await copyFile(index, temporary);
    env.GIT_INDEX_FILE = temporary;
    const staged = await commit(await git('write-tree'), head);
    await git('add', '-A', '--', '.');
    const work = await commit(await git('write-tree'), head, staged);
    await retain(git, ref, work);
    await log(`💾 Preserved interrupted work in local Git ref ${ref} (staged state at ${ref}^2). Edits remain in the checkout.`);
    await confirmHead();
    return ref;
  } finally {
    await rm(temporary, { force: true });
  }
}
