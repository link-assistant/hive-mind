import { join } from 'node:path';
import { readFile, lstat, realpath, opendir } from 'node:fs/promises';
import { createNetworkRetryWindow } from '../../network/retry-window.mjs';
import { routeClone } from '../../git-hosting/routing.mjs';
import { ghWithRateLimitRetry } from '../rate-limit.mjs';
import { assertEmptyCloneTarget } from '../../git/fresh-clone.mjs';

// The transfer counter includes rate-limit retries. Never start a second
// transfer over the previous destination, including after cancellation.
export function cloneTransfer({ $, progress, signal, tempDir, log, preserve, sample }) {
  const run = async (strings, ...values) => {
    let tail = '';
    const command = $.raw({ mirror: false, captureLimit: 1024 * 1024, ...(signal && { signal }) })(strings, ...values);
    const observe = chunk => {
      tail = (tail + String(chunk)).slice(-8192);
      progress.data(chunk);
    };
    command.on?.('stdout', observe);
    command.on?.('stderr', observe);
    let pending, result;
    const timer = setInterval(() => {
      pending ??= Promise.all([packBytes(tempDir), sample?.()])
        .then(([bytes]) => progress.pack(bytes))
        .catch(() => {})
        .finally(() => {
          pending = null;
        });
    }, 10000);
    timer.unref();
    try {
      result = await command;
    } finally {
      clearInterval(timer);
      await pending;
    }
    if (Object.values(result.captureStatus || {}).some(status => status !== 'complete')) return { ...result, stderr: (result.stderr?.toString() ?? '') + '\n' + tail };
    return result;
  };
  let transfer = 0;
  let betweenTransfers = false;
  const begin = async () => {
    try {
      signal?.throwIfAborted();
      await assertEmptyCloneTarget(tempDir);
      signal?.throwIfAborted();
    } catch (error) {
      if (transfer) progress.failed(signal?.aborted ? 'CANCELLED' : 'INVALID_DESTINATION');
      throw error;
    }
    betweenTransfers = false;
    progress.begin(++transfer);
  };
  const clone = (strings, ...values) =>
    ghWithRateLimitRetry(() => routeClone(run, strings, values), {
      label: '$gh (gh repo clone)',
      log,
      // A clone only reads the remote. Keep the local destination under the
      // checkout owner's single-attempt verification and preservation policy.
      retryTruncatedReply: true,
      transientMaxAttempts: 1,
      beforeRateLimitRetry: async () => {
        betweenTransfers = true;
        try {
          await preserve();
        } catch (error) {
          progress.failed('PRESERVATION_FAILED');
          throw error;
        }
      },
      signal,
      onRateLimitWait: delay => progress.retry('RATE_LIMIT', delay),
      afterRateLimitWait: begin,
    });
  return {
    begin,
    clone,
    get betweenTransfers() {
      return betweenTransfers;
    },
  };
}

// Git can be silent for minutes while index-pack is still receiving data.
// Sample only this checkout, even if an interrupted clone left a symlink.
export async function packBytes(root) {
  const dir = join(root, '.git', 'objects', 'pack');
  if ((await realpath(dir)) !== dir) return;
  let total = 0,
    entries = 0;
  for await (const file of await opendir(dir)) {
    if (++entries > 128) return;
    if (file.isFile() && /^(?:tmp_pack_[a-zA-Z0-9]+|pack-[a-f0-9]+\.pack)$/u.test(file.name)) total += (await lstat(join(dir, file.name))).size;
  }
  return total;
}

// The Linux cgroup v2 freezer accounts only intentional freezes. A silent
// process, a slow transfer or a delayed timer is not evidence of a pause.
// Use only the task's own cgroup namespace. Fall back to wall time when
// /sys is unavailable, the task moved, or the kernel lacks the counter.
async function localFreeze() {
  if (process.platform !== 'linux' || (await readFile('/proc/self/cgroup', 'utf8')).trim() !== '0::/') return;
  return readFile('/sys/fs/cgroup/cgroup.stat.local', 'utf8');
}

export async function cloneRetryWindow({ readFrozen = localFreeze, now = Date.now, ...options } = {}) {
  let last,
    at,
    paused = 0;
  const sample = async () => {
    const text = await readFrozen().catch(() => undefined);
    const current = now();
    const counter = Number(/^frozen_usec (\d+)$/mu.exec(text)?.[1]);
    if (Number.isSafeInteger(last) && Number.isSafeInteger(counter) && counter >= last) {
      const elapsed = Math.floor((counter - last) / 1000);
      if (elapsed <= current - at) paused += elapsed;
    }
    at = current;
    last = counter;
  };
  await sample();
  return { ...createNetworkRetryWindow({ ...options, now, pausedMs: () => paused }), sample };
}
