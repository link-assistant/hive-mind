// A local object is not proof of off-worker retrieval. Keep the workspace
// until an operator has verified the copy and cleared the retention marker.
import { lstat, mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const marker = 'hive-mind-pending-evidence';
export const retentionWarning = 'Development log evidence pending retrieval. Keep the workspace and verify the manifest objects before cleanup.';

export async function retainPublication(root) {
  const git = join(root, '.git');
  if (!(await lstat(git)).isDirectory()) throw new Error('Cannot secure the development log retention directory');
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

async function pending(root, name) {
  try {
    await lstat(join(root, '.git', name));
    return true;
  } catch (error) {
    return !['ENOENT', 'ENOTDIR'].includes(error.code);
  }
}

export async function evidencePending(root) {
  return (await pending(root, marker)) || pending(root, verification);
}

export async function containerEvidencePending(name, execute = promisify(execFile)) {
  // Inspect a stopped container without starting it. An interrupted or
  // truncated inventory cannot authorize destructive cleanup.
  try {
    const { stdout } = await execute('docker', ['diff', '--', name], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
    return stdout.split('\n').some(line => line.endsWith('/.git/' + marker) || line.endsWith('/.git/' + verification));
  } catch {
    return true;
  }
}
