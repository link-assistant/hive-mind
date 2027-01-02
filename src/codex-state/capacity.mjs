import { availableBytes } from '../lib/resources/fragment.mjs';
import { lstat, readdir, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { requireCapacity, withCapacity } from '../pressure/state.mjs';

export async function databaseBytes(directory) {
  let bytes = 0;
  for (const file of await readdir(directory, { withFileTypes: true })) {
    if (file.isFile() && /\.sqlite(?:-(wal|shm|journal))?$/.test(file.name)) bytes += (await lstat(join(directory, file.name))).size;
  }
  return bytes;
}

// Reserve two copies, a staging generation and one WAL-sized expansion.
// Check again after waiting for the native lock. Avoid taking the capacity
// lock from inside history.lock (a launch acquires them in the other order).
export async function databaseCapacity(sqlite, work, empty = false) {
  const bytes = empty ? 0 : Math.max(await databaseBytes(sqlite), work ? await databaseBytes(work) : 0);
  const extra = 4 * bytes + 16 * 1024 * 1024;
  const free = availableBytes(await statfs(sqlite));
  if (free < extra) throw Object.assign(new Error('Insufficient space for database copies, WAL and staging'), { code: 'ENOSPC', capacity: true });
  await requireCapacity({ extra });
}

export async function allocate(operation, allocated) {
  return withCapacity({ allocated }, operation);
}
