// A local object is not proof of off-worker retrieval. Keep the workspace
// until an operator has verified the copy and cleared the retention marker.
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const marker = 'hive-mind-pending-evidence';
export const retentionWarning = 'Development log evidence pending retrieval. Keep the workspace and verify the manifest objects before cleanup.';

export async function retainPublication(root) {
  const git = join(root, '.git');
  if (!(await lstat(git)).isDirectory()) throw new Error('Cannot secure the development log retention directory');
  await mkdir(join(git, marker), { recursive: true, mode: 0o700 });
}
export async function evidencePending(root) {
  try {
    await lstat(join(root, '.git', marker));
    return true;
  } catch (error) {
    return !['ENOENT', 'ENOTDIR'].includes(error.code);
  }
}

export async function containerEvidencePending(name, execute = promisify(execFile)) {
  // Inspect a stopped container without starting it. An interrupted or
  // truncated inventory cannot authorize destructive cleanup.
  try {
    const { stdout } = await execute('docker', ['diff', '--', name], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
    return stdout.split('\n').some(line => line.endsWith('/.git/' + marker));
  } catch {
    return true;
  }
}
