import { statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { resolveBotStateDir } from '../sessions/store.mjs';
import { resolveBotLogDir } from '../telegram/state/logger.mjs';

// Do not publish paths, exceptions or mount names. An ENOENT for a new log
// directory can be measured at its nearest existing ancestor.
export async function volumeHealth(path, minimumBytes = 0, probe = statfs) {
  try {
    const stat = await probe(path);
    const bytes = Number(stat.bavail) * Number(stat.bsize);
    const inodes = Number(stat.files) > 0 ? Number(stat.ffree) : null;
    const reason = inodes === 0 ? 'inodes' : !Number.isFinite(bytes) ? 'unknown' : bytes <= minimumBytes ? 'ENOSPC' : null;
    return { bytes, inodes, reason };
  } catch (error) {
    if (error.code === 'ENOENT' && dirname(path) !== path) return volumeHealth(dirname(path), minimumBytes, probe);
    return { reason: ['ENOSPC', 'EDQUOT', 'EROFS', 'EIO'].includes(error.code) ? error.code : 'unknown' };
  }
}
export async function recoveryVolumes({ logPath, probe } = {}) {
  const paths = { state: resolveBotStateDir(), logs: resolveBotLogDir(), ...(logPath && { execution: dirname(logPath) }) };
  return Promise.all(Object.entries(paths).map(async ([volume, path]) => ({ volume, ...(await volumeHealth(path, 1024 * 1024, probe)) })));
}
