// A local object is not proof of off-worker retrieval. Keep the workspace
// until an operator has verified the copy and cleared the retention marker.
import { lstat, mkdir, readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const marker = 'hive-mind-pending-evidence';
export const retentionWarning = 'Development log evidence pending retrieval. Keep the workspace and verify the manifest objects before cleanup.';

async function pointer(path) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 8192) throw new Error('Invalid worktree pointer');
  const text = (await readFile(path, 'utf8')).replace(/\r?\n$/, '');
  if (!text || /[\n\r\0]/.test(text)) throw new Error('Invalid worktree pointer');
  return text;
}

// Linked checkouts use a gitfile. Require Git's reciprocal pointer before
// writing a marker outside the checkout. Both paths may be relative.
async function gitDirectory(path, stat) {
  if (stat.isDirectory()) return path;
  const ref = await pointer(path);
  if (!ref.startsWith('gitdir: ')) throw new Error('Invalid Git directory');
  const directory = resolve(dirname(path), ref.slice(8));
  const back = await pointer(join(directory, 'gitdir'));
  if (!(await lstat(directory)).isDirectory() || (await realpath(resolve(directory, back))) !== (await realpath(path))) throw new Error('Mismatched worktree pointer');
  return directory;
}

export async function retainPublication(root) {
  const path = join(root, '.git');
  const git = await gitDirectory(path, await lstat(path));
  await mkdir(join(git, marker), { recursive: true, mode: 0o700 });
}
// Do not push a descendant of an unverified session on the next retry.
// A crash between commit and verification must also keep this checkout.
const verification = 'hive-mind-publication-check';
export async function reservePublication(git) {
  const result = await git`git rev-parse --absolute-git-dir`;
  const directory = String(result.stdout).trimEnd();
  if (result.code !== 0 || !isAbsolute(directory)) throw new Error('Cannot locate Git directory for development log verification');
  const path = join(directory, verification);
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Development log verification pending. Check for an active publisher and review the local commit before clearing ' + path, { cause: error });
    throw error;
  }
  return path;
}

async function pending(directory) {
  for (const name of [marker, verification]) {
    try {
      await lstat(join(directory, name));
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return false;
}

export async function evidencePending(root) {
  const path = join(root, '.git');
  let stat;
  try {
    stat = await lstat(path);
  } catch (error) {
    return error.code !== 'ENOENT';
  }
  try {
    const git = await gitDirectory(path, stat);
    if (await pending(git)) return true;
    // Deleting the primary checkout removes every linked checkout's metadata.
    if (stat.isDirectory()) {
      const links = join(git, 'worktrees');
      let entries;
      try {
        entries = await readdir(links);
      } catch (error) {
        return error.code !== 'ENOENT';
      }
      for (const name of entries) if (await pending(join(links, name))) return true;
    }
    return false;
  } catch {
    // Unreadable metadata cannot authorize destructive cleanup.
    return true;
  }
}

export async function containerEvidencePending(name, execute = promisify(execFile)) {
  // Inspect a stopped container without starting it. An interrupted or
  // truncated inventory cannot authorize destructive cleanup.
  try {
    const { stdout } = await execute('docker', ['diff', '--', name], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
    return stdout.split('\n').some(line => line.endsWith('/' + marker) || line.endsWith('/' + verification));
  } catch {
    return true;
  }
}
