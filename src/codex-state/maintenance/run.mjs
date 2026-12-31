import { performance } from 'node:perf_hooks';
import { fork } from 'node:child_process';

// Spawn after acquiring history.lock. Sharing its open description keeps the
// store serialized even if the supervisor dies while SQLite is committing.
export function runMaintenance(request, lockFd, warn, { signal, worker = new URL('./worker.mjs', import.meta.url) } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const child = fork(worker, [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc', lockFd],
      execArgv: ['--max-old-space-size=64'],
      env: { PATH: '/usr/bin:/bin', UV_THREADPOOL_SIZE: '1' },
      signal,
      // Heavy turn metadata can legitimately exceed five minutes. The
      // worker deadline is separate from queue admission.
      timeout: ['prepare', 'merge', 'history'].includes(request.operation) ? 1_800_000 : 300_000,
      killSignal: 'SIGKILL',
    });
    let failure;
    let receipt;
    child.once('error', error => {
      failure ??= error;
    });
    child.on('message', message => {
      if (message.failure) failure ??= Object.assign(new Error(message.failure.message), message.failure);
      if (message.warning) warn(message.warning);
      if (message.done) receipt = message;
    });
    // Even a successful receipt cannot authorize cleanup before a clean exit.
    child.once('close', (code, reason) => {
      if (failure) return reject(failure);
      if (!receipt || code !== 0) return reject(Object.assign(new Error(`Codex SQLite ${request.operation} worker incomplete (${reason || code})`), { code: 'SQLITE_WORKER_FAILED' }));
      if (request.verbose) warn(`[codex-sqlite] ${request.operation} durationMs=${Math.round(performance.now() - start)} maxRSSKiB=${receipt.maxRSS} cpuUs=${receipt.userCPUTime + receipt.systemCPUTime}`);
      resolve(receipt.result);
    });
    child.send(request, error => {
      if (error) failure ??= error;
    });
  });
}
