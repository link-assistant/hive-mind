/**
 * Interruptible sleep utility for long-running wait loops.
 *
 * Replaces raw `await new Promise(r => setTimeout(r, ms))` with a sleep
 * that resolves immediately on SIGINT, so the process exit handler chain
 * is not blocked by a lingering timer.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1574
 */

// Backoffs and retries must never interpret interruption as a successful
// delay. Share one listener per handled signal across concurrent tasks.
// Leave default signal termination intact in standalone CLI processes.
const delays = new Set();
function cancelDelays() {
  for (const cancel of delays) cancel();
}

export function interruptibleDelay(ms, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      delays.delete(cancel);
      if (!delays.size) {
        process.off('SIGINT', cancelDelays);
        process.off('SIGTERM', cancelDelays);
      }
    };
    const cancel = () => {
      finish();
      reject(new globalThis.DOMException('Shutdown interrupted wait', 'AbortError'));
    };
    const timer = setTimeout(() => {
      finish();
      resolve();
    }, ms);
    if (shutdownState || signal?.aborted) return cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    if (!delays.size) {
      for (const signal of ['SIGINT', 'SIGTERM']) if (process.listenerCount(signal)) process.on(signal, cancelDelays);
    }
    delays.add(cancel);
  });
}

/**
 * Issue #4048: process-wide "shutdown in progress" flag.
 *
 * A /stop of an auto-merge session showed the watch loop starting a brand-new
 * CI check (and its 10s consensus sleep) while the interrupt handler was still
 * uploading the 41 MB log. The signal woke `interruptibleSleep`, the loop
 * ignored `{ interrupted: true }`, and the extra GitHub traffic competed with
 * the upload until `docker stop` killed the container after its grace period.
 *
 * lib/runtime/exit-handler.mjs sets this flag right before it runs the interrupt
 * handler (it does not when shutdown is deferred or delegated), and every
 * later sleep resolves at once so monitoring loops can stand down.
 */
let shutdownState = null;

export const markShutdownInProgress = (reason = 'signal') => {
  if (!shutdownState) shutdownState = { reason, at: Date.now() };
  cancelDelays();
  interruptSleeps();
  return shutdownState;
};

export const isShutdownInProgress = () => shutdownState !== null;

export const getShutdownState = () => shutdownState;

/** Tests only. */
export const resetShutdownStateForTests = () => {
  shutdownState = null;
};

/**
 * Keep the process alive without doing anything until the exit handler calls
 * `process.exit()`. Monitoring loops call this once shutdown is in progress
 * instead of returning (which callers would treat as a finished run).
 */
export const parkUntilExit = () => new Promise(() => setInterval(() => {}, 1 << 30));

/**
 * If shutdown is in progress, log `message` (called with the signal name) and
 * park until the exit handler ends the process; otherwise return at once.
 */
export const parkIfShuttingDown = async (log, message = reason => `🛑 ${reason} received — waiting for the interrupt handler to finish`, { park = parkUntilExit } = {}) => {
  if (!shutdownState) return;
  if (typeof log === 'function') await log(message(shutdownState.reason));
  await park();
};

const sleeps = new Set();
function interruptSleeps() {
  for (const interrupt of sleeps) interrupt();
}

/**
 * Sleep for `ms` milliseconds, but resolve early if SIGINT or SIGTERM is received.
 *
 * When the signal fires during the sleep, the timer is cleared and the promise
 * resolves with `{ interrupted: true }`. The existing signal handlers (from
 * lib/runtime/exit-handler.mjs) continue to run normally — this function does NOT
 * consume or re-emit the signal, it only ensures its own timer doesn't
 * block the event loop.
 *
 * Issue #1823: SIGTERM is also honoured because hive forwards the operator's CTRL+C to each
 * /solve worker as SIGTERM. When solve is only idle-waiting here (e.g. for CI/CD), it must stop
 * immediately rather than sleep out the remaining delay.
 *
 * @param {number} ms - Duration in milliseconds
 * @returns {Promise<{interrupted: boolean}>}
 */
export function interruptibleSleep(ms) {
  if (shutdownState) return Promise.resolve({ interrupted: true });
  return new Promise(resolve => {
    let timer;

    const cleanupListeners = () => {
      sleeps.delete(onInterrupt);
      if (sleeps.size) return;
      process.off('SIGINT', interruptSleeps);
      process.off('SIGTERM', interruptSleeps);
    };

    const onInterrupt = () => {
      clearTimeout(timer);
      cleanupListeners();
      resolve({ interrupted: true });
    };

    timer = setTimeout(() => {
      cleanupListeners();
      resolve({ interrupted: false });
    }, ms);

    if (!sleeps.size) {
      process.on('SIGINT', interruptSleeps);
      process.on('SIGTERM', interruptSleeps);
    }
    sleeps.add(onInterrupt);
  });
}

/**
 * Sleep for `ms` milliseconds, resolving early if SIGINT/SIGTERM arrives or if
 * `isCancelled()` starts returning true.
 *
 * Issue #2072: polling loops used to `await new Promise(r => setTimeout(r, pollInterval))`
 * and only re-check cancellation on the next iteration. With a 30s poll interval that
 * made `/merge` keep running for up to a full interval after the Cancel button was
 * pressed. Sleeping in short steps lets cancellation take effect within `stepMs`.
 *
 * @param {number} ms - Duration in milliseconds
 * @param {Function|null} isCancelled - Predicate polled during the sleep
 * @param {Object} [options]
 * @param {number} [options.stepMs=100] - Granularity at which `isCancelled` is polled
 * @returns {Promise<{interrupted: boolean, cancelled: boolean}>}
 */
export async function cancellableSleep(ms, isCancelled = null, options = {}) {
  const { stepMs = 100 } = options;

  if (!isCancelled) {
    const { interrupted } = await interruptibleSleep(ms);
    return { interrupted, cancelled: false };
  }

  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (isCancelled()) return { interrupted: false, cancelled: true };
    const { interrupted } = await interruptibleSleep(Math.min(stepMs, deadline - Date.now()));
    if (interrupted) return { interrupted: true, cancelled: isCancelled() };
  }

  return { interrupted: false, cancelled: isCancelled() };
}

export default { interruptibleSleep, cancellableSleep, markShutdownInProgress, isShutdownInProgress, getShutdownState, parkUntilExit, parkIfShuttingDown };
