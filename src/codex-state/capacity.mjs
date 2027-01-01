import { lstat, readdir, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { requireCapacity, withCapacity } from '../pressure/state.mjs';

async function size(directory) {
  let bytes = 0;
  for (const file of await readdir(directory, { withFileTypes: true })) {
    if (file.isFile() && /\.sqlite(?:-(wal|shm|journal))?$/.test(file.name)) bytes += (await lstat(join(directory, file.name))).size;
  }
  return bytes;
}

// Reserve two copies, a staging generation and one WAL-sized expansion.
// Check again after waiting for the native lock. Avoid taking the capacity
// lock from inside history.lock (a launch acquires them in the other order).
export async function databaseCapacity(sqlite, work) {
  const bytes = Math.max(await size(sqlite), work ? await size(work) : 0);
  const extra = 4 * bytes + 16 * 1024 * 1024;
  const { bavail, bsize } = await statfs(sqlite);
  if (bavail * bsize < extra) throw Object.assign(new Error('Insufficient space for database copies, WAL and staging'), { code: 'ENOSPC', capacity: true });
  await requireCapacity({ extra });
}

export async function allocate(operation, allocated) {
  return withCapacity({ allocated }, operation);
}
