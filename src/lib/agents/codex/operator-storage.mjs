import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const transient = ['EINVAL', 'EIO', 'ESTALE', 'ENOENT', 'EBUSY', 'EAGAIN'];
export async function retryStorageRead(read) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt === 2 || !transient.includes(error.code)) throw error;
      await delay((attempt + 1) * 25);
    }
  }
}

// Re-read the directory entry after readlink. Never combine a stale inode
// with the destination of another generation during operator login/logout.
export function operatorEntry(link, target) {
  return retryStorageRead(async () => {
    const current = await fs.lstat(link);
    if (!current.isSymbolicLink()) return { current, linked: false };
    const rawTarget = await fs.readlink(link);
    const after = await fs.lstat(link);
    if (current.dev !== after.dev || current.ino !== after.ino || current.ctimeMs !== after.ctimeMs) throw Object.assign(new Error('Operator storage changed'), { code: 'ESTALE' });
    return { current, rawTarget, linked: rawTarget === target || rawTarget === path.relative(path.dirname(link), target) };
  }).catch(async error => {
    if (error.code === 'ENOENT') {
      const missing = await fs.lstat(link).then(
        () => false,
        e => e.code === 'ENOENT'
      );
      if (missing) return { current: null, linked: false };
    }
    throw error;
  });
}
