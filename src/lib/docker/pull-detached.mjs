/**
 * `docker pull` that outlives the time Hive Mind is willing to wait for it
 * (issue #3207).
 *
 * `execFile` with a `timeout` kills the `docker pull` client when the budget
 * elapses. The daemon then cancels the pull, and with the containerd image
 * store the layers it already fetched stay pinned by a containerd lease —
 * about 17 GB of a Formal AI image, invisible to `docker image ls` and
 * `docker image prune`, for the lease's 6 hours. The next task then starts the
 * same download from scratch and is cut short again.
 *
 * A pull started here is detached from the caller: when the budget elapses the
 * caller stops waiting and gets a timeout error, but the pull keeps running.
 * Its layers become an ordinary image instead of leased leftovers, and the next
 * task finds that image locally. The daemon joins a second pull of the same
 * reference to the running one, so a retry does not download anything twice.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/3207
 */

import { retryNetwork } from '../network/retry.mjs';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

/**
 * The real `execFile` runner the Formal AI modules default to. A pull is
 * detached only when it runs through this runner; a test stub passed as `run`
 * keeps driving `docker pull` itself.
 */
export const dockerExecFileAsync = promisify(execFile);

/**
 * Run `docker <args>` detached, with its output in a temporary file rather
 * than a pipe (a pipe whose reader is gone would end the pull with SIGPIPE).
 *
 * Resolves with `{ stdout }` when the pull finishes in time. Rejects with the
 * pull's own output as `stderr` when it fails, or — when `timeoutMs` elapses
 * first — with `code: 'ETIMEDOUT'` and `continuesInBackground: true` while the
 * pull goes on.
 */
export const startDetachedDockerPull = (args, options = {}) => retryNetwork(timeoutMs => pullDockerImageOnce(args, { ...options, timeoutMs }), { timeoutMs: options.timeoutMs });

// Callers with their own retry schedule share the detached child lifecycle.
export const pullDockerImageOnce = async (args, { timeoutMs, spawnImpl = spawn, tmpDir = os.tmpdir() } = {}) => {
  const outputDir = await fs.mkdtemp(path.join(tmpDir, 'hive-mind-docker-pull-'));
  const cleanup = () => fs.rm(outputDir, { recursive: true, force: true }).catch(() => {});
  let file;
  let child;
  try {
    file = await fs.open(path.join(outputDir, 'output.log'), 'w+');
    child = spawnImpl('docker', args, { detached: true, stdio: ['ignore', file.fd, file.fd] });
  } catch (error) {
    await file?.close().catch(() => {});
    await cleanup();
    throw error;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = async (failure, code, signal) => {
      if (timer) clearTimeout(timer);
      const timedOut = settled;
      settled = true;
      let output = '';
      try {
        if (!timedOut && !failure) {
          // Keep the daemon's last status or error, regardless of layer count.
          const { size } = await file.stat();
          const buffer = Buffer.alloc(Math.min(size, 65536));
          const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length);
          output = buffer.toString('utf8', 0, bytesRead).trim();
        }
      } catch {
        // Diagnostic output is optional.
      } finally {
        await file.close().catch(() => {});
        await cleanup();
      }
      if (timedOut) return;
      if (failure) {
        reject(failure);
        return;
      }
      if (code === 0) {
        resolve({ stdout: output, stderr: '' });
        return;
      }
      const error = new Error(`Command failed: docker ${args.join(' ')}${output ? `\n${output}` : ''}`);
      Object.assign(error, { code, signal, stderr: output, stdout: '' });
      reject(error);
    };
    child.once('error', error => finish(error));
    child.once('exit', (code, signal) => finish(null, code, signal));
    const ms = Number(timeoutMs);
    if (!Number.isFinite(ms) || ms <= 0) return;
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // Stop waiting, not pulling: the pull no longer keeps this process alive.
      child.unref();
      const error = new Error(`docker ${args.join(' ')} did not finish in time; it continues in the background (pid ${child.pid ?? 'unknown'})`);
      Object.assign(error, { code: 'ETIMEDOUT', continuesInBackground: true, pid: child.pid ?? null, stderr: '', stdout: '' });
      reject(error);
    }, ms);
    timer.unref?.();
  });
};

/**
 * Pull through the caller's `run` seam: detached when that is the real
 * runner, as a plain `run('docker', args)` otherwise.
 */
export const pullDockerImage = (args, { run = dockerExecFileAsync, timeoutMs, spawnImpl } = {}) => (run === dockerExecFileAsync ? startDetachedDockerPull(args, { timeoutMs, spawnImpl }) : retryNetwork(remaining => run('docker', args, { encoding: 'utf8', timeout: remaining }), { timeoutMs }));

export default { dockerExecFileAsync, pullDockerImage, startDetachedDockerPull };
