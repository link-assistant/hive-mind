import { fragment } from '../resources/fragment.mjs';
import { interruptibleDelay } from '../runtime/interruptible-sleep.mjs';
import { statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { resolveBotStateDir } from '../sessions/store.mjs';
import { resolveBotLogDir } from '../telegram/state/logger.mjs';

// Do not publish paths, exceptions or mount names. An ENOENT for a new log
// directory can be measured at its nearest existing ancestor.
export async function volumeHealth(path, minimumBytes = 0, probe = statfs) {
  try {
    const stat = await probe(path);
    const volumeStats = stat;
    const bsize = fragment(volumeStats);
    const { bavail, files, ffree, blocks, bfree } = volumeStats;
    const count = n => Number.isSafeInteger(n) && n >= 0;
    if (![bavail, bsize, files, ffree].every(count) || !bsize || ffree > files || !Number.isFinite(minimumBytes) || minimumBytes < 0) return { reason: 'unknown' };
    if (blocks !== undefined && (!count(blocks) || blocks < bavail)) return { reason: 'unknown' };
    if (bfree !== undefined && (!count(bfree) || bfree < bavail || bfree > blocks)) return { reason: 'unknown' };
    const bytes = bavail * bsize;
    // Some filesystems do not advertise an inode limit.
    const inodes = files > 0 ? ffree : null;
    const reason = inodes === 0 ? 'inodes' : !count(bytes) ? 'unknown' : bytes <= minimumBytes ? 'ENOSPC' : null;
    return { bytes, inodes, reason };
  } catch (error) {
    if (error?.code === 'ENOENT' && dirname(path) !== path) return volumeHealth(dirname(path), minimumBytes, probe);
    return { reason: ['ENOSPC', 'EDQUOT', 'EROFS', 'EIO'].includes(error?.code) ? error?.code : 'unknown' };
  }
}
export async function recoveryVolumes({ logPath, probe } = {}) {
  const paths = { state: resolveBotStateDir(), logs: resolveBotLogDir(), ...(logPath && { execution: dirname(logPath) }) };
  return Promise.all(Object.entries(paths).map(async ([volume, path]) => ({ volume, ...(await volumeHealth(path, 1024 * 1024, probe)) })));
}

// State, logs and Docker can be on different filesystems. A writable layer
// snapshot has its own larger guard after this common recovery admission.
export async function waitForRecoveryVolumes({ sessionInfo, runner, attempt, notify, minimumBytes, verbose, probe, signal, now = Date.now, sleep, waitMs = 30 * 60000, pollMs = 60000 }) {
  const { waitForSnapshotDiskHeadroom } = await import('../sessions/kill-recovery-snapshot-guard.mjs');
  let blocked = [];
  const check = await waitForSnapshotDiskHeadroom({
    now,
    sleep:
      sleep ??
      (ms =>
        interruptibleDelay(ms, { signal }).catch(error => {
          if (!signal?.aborted) throw error;
        })),
    waitMs,
    pollMs,
    requireKnown: true,
    cancelled: () => sessionInfo.stopPending || sessionInfo.stopRequestedByUser || signal?.aborted,
    measure: async () => {
      const volumes = await recoveryVolumes({ logPath: sessionInfo.logPath, probe });
      const docker = await Promise.resolve()
        .then(() => runner.checkDockerDiskSpace(verbose, { requireRoot: true }))
        .catch(() => null);
      const bytes = Number.isFinite(docker?.availableGiB) && docker.availableGiB >= 0 ? docker.availableGiB * 2 ** 30 : null;
      volumes.push({ volume: 'docker', bytes, reason: docker?.reason || (!Number.isFinite(bytes) || !Number.isFinite(minimumBytes) || minimumBytes < 0 ? 'unknown' : bytes < minimumBytes ? 'reserve' : null) });
      blocked = volumes.filter(v => v.reason);
      sessionInfo.recoveryVolumes = volumes;
      return { writableBytes: 0, reserveBytes: minimumBytes, availableBytes: blocked.length ? null : bytes };
    },
    onWaiting: async () => {
      const next = new Date(now() + pollMs).toISOString();
      await notify({ phase: 'waiting', attempt, reason: 'Recovery blocked by ' + blocked.map(v => v.volume + ' ' + v.reason).join(', ') + '. Next check ' + next + '.', nextCheck: next });
    },
  });
  return { ok: check.ok, blocked };
}
