#!/usr/bin/env node
import { flushOutput } from './flush-output.mjs';

/**
 * Centralized exit handler to ensure log path is always displayed
 * This module ensures that the absolute log path is shown whenever
 * the process exits, whether due to normal completion, errors, or signals.
 */

// Issue #1823: working-session guard for --do-not-shutdown-in-the-middle-of-working-session.
// Static import is safe: lib/sessions/working-session.mjs has no heavy deps and does NOT import this module.
import { isFlagEnabled as isWorkingSessionFlagEnabled, isWorkingSessionActive, requestShutdown as requestWorkingSessionShutdown, forceKillActiveChildren as forceKillWorkingSessionChildren } from '../sessions/working-session.mjs';
// Issue #2090: preserve the development log on every exit path (usage limit
// reached, tool failure, repository setup failure, graceful shutdown,
// auto-continue hand-off). No-op unless solve registered a finalizer, so hive
// and other consumers of this module are unaffected.
import { finalizeActiveDevelopmentLog } from '../github/logs/development-log.finalize.mjs';
// Issue #4048: tell monitoring loops a shutdown is running so they stand down
// instead of starting new GitHub checks while the interrupt handler uploads logs.
import { markShutdownInProgress } from './interruptible-sleep.mjs';

// Lazy-load Sentry to avoid keeping the event loop alive when not needed
let Sentry = null;
const getSentry = async () => {
  if (Sentry === null) {
    try {
      Sentry = await import('@sentry/node');
    } catch {
      // If Sentry is not available, just return null
      Sentry = { close: async () => {} };
    }
  }
  return Sentry;
};

// Keep track of whether we've already shown the exit message
let exitMessageShown = false;
let getLogPathFunction = null;
let logFunction = null;
let cleanupFunction = null;
let interruptFunction = null;
let interruptHandlerRan = false;
let preExitFunction = null;
let preExitHandlerRan = false;

// Issue #1823: When an external owner (e.g. hive's gracefulShutdown) takes over signal
// handling, the global SIGINT/SIGTERM handlers must stand down and NOT call process.exit().
// Otherwise the global handler's process.exit() races with the external graceful handler
// and cuts its wait short — the root cause of premature shutdown that aborts an in-flight
// /solve (and its codex child) mid-turn. Defaults to false to preserve existing behavior
// for solve.mjs, telegram-bot, and other entry points that rely on the global handlers.
let signalHandlingDelegated = false;

/**
 * Initialize the exit handler with required dependencies
 * @param {Function} getLogPath - Function that returns the current log path
 * @param {Function} log - Logging function
 * @param {Function} cleanup - Optional cleanup function to call on exit
 * @param {Function} interrupt - Optional interrupt function to call on SIGINT/SIGTERM before cleanup
 *                               (e.g., auto-commit uncommitted changes, upload logs)
 */
export const initializeExitHandler = (getLogPath, log, cleanup = null, interrupt = null, preExit = null) => {
  getLogPathFunction = getLogPath;
  logFunction = log;
  cleanupFunction = cleanup;
  interruptFunction = interrupt;
  preExitFunction = preExit;
};

export const setPreExitHandler = preExit => {
  preExitFunction = preExit;
};

// Issue #2312: work that must happen once on every exit path, success or failure,
// before the process goes away (e.g. restoring pull requests left in draft).
let runEndHook = null;
let runEndHookRan = false;

export const setRunEndHook = hook => {
  runEndHook = hook;
  runEndHookRan = false;
};

const runRunEndHookOnce = async ({ code, reason }) => {
  if (!runEndHook || runEndHookRan) return;
  runEndHookRan = true;
  try {
    await runEndHook({ code, reason });
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    if (logFunction) {
      await logFunction(`⚠️  Run-end handler failed: ${message}`, { level: 'warning' });
    } else {
      console.warn(`⚠️  Run-end handler failed: ${message}`);
    }
  }
};

/**
 * Issue #1823: Delegate SIGINT/SIGTERM handling to an external graceful shutdown owner.
 *
 * When enabled, the global SIGINT/SIGTERM handlers installed by installGlobalExitHandlers()
 * stand down (return early) instead of calling process.exit(). This lets a caller such as
 * hive's gracefulShutdown() fully wait for in-progress work (e.g. an executing /solve) to
 * finish and then exit via safeExit(), without the global handler racing it to process.exit().
 *
 * @param {boolean} enabled - true to delegate (caller owns exit), false to restore default.
 */
export const delegateSignalHandling = (enabled = true) => {
  signalHandlingDelegated = enabled;
};

/**
 * Display the exit message with log path
 */
const showExitMessage = async (reason = 'Process exiting', code = 0, warning = false) => {
  if (exitMessageShown || !getLogPathFunction || !logFunction) {
    return;
  }

  exitMessageShown = true;

  // Get the current log path dynamically
  const currentLogPath = await getLogPathFunction();

  // Always show the log path on exit
  await logFunction('');
  if (code === 0) {
    await logFunction(`✅ ${reason}`);
  } else if (warning) {
    await logFunction(`⚠️  ${reason}`, { level: 'warning' });
  } else {
    await logFunction(`❌ ${reason}`, { level: 'error' });
  }
  await logFunction(`📁 Full log file: ${currentLogPath}`);
};

/**
 * Drain and unref active Node.js handles so the event loop can exit naturally.
 *
 * Issue #1431: After all work completes, several handle types keep the event loop
 * alive and prevent the process from exiting on its own:
 *
 *   - ReadStream  — process.stdin is never unreferenced. Node keeps it open so the
 *                   process can receive user input, but a CLI tool is done with input
 *                   at this point.  Calling .unref() signals that this handle should
 *                   not prevent exit.
 *
 *   - Socket (×2) — Node 18+ built-in fetch() uses undici internally. Each HTTP
 *                   request leaves a keep-alive socket in undici's global connection
 *                   pool. Calling getGlobalDispatcher().close() drains and destroys
 *                   all pooled connections.
 *
 *   - ChildProcess — command-stream spawns child processes. The handle stays alive
 *                    until the OS reclaims the process entry. Calling .unref() on
 *                    each surviving child lets Node exit without waiting for them.
 *
 *   - WriteStream (×2) — process.stdout and process.stderr are always-open writable
 *                        streams. On non-TTY file descriptors (e.g. pipes, redirects)
 *                        they can keep the event loop alive. Calling .unref() is safe
 *                        because we have already finished all output at this point.
 *
 * All of these are "unref" fixes — the handles are not forcibly destroyed, just
 * marked as non-blocking so the event loop considers the process idle once all real
 * async work is done. This is the idiomatic Node.js pattern for CLI tools.
 */
const drainHandles = async () => {
  // 1. Unref process.stdin so a dangling ReadStream cannot block exit.
  try {
    if (process.stdin && !process.stdin.destroyed) {
      process.stdin.unref();
    }
  } catch {
    // Ignore — stdin may already be closed
  }

  // 2. Close undici's global dispatcher to drain keep-alive HTTP sockets (Socket handles).
  //    Node 18+ built-in fetch uses undici; each fetch() call may leave a socket in the
  //    pool. getGlobalDispatcher().close() is the documented way to drain them.
  try {
    const { getGlobalDispatcher } = await import('undici');
    const dispatcher = getGlobalDispatcher();
    if (dispatcher && typeof dispatcher.close === 'function') {
      await Promise.race([
        dispatcher.close(),
        new Promise(resolve => setTimeout(resolve, 1000)), // hard 1s deadline
      ]);
    }
  } catch {
    // undici may not be available in all Node versions — safe to ignore
  }

  // 3. Detect surviving child processes from command-stream.
  //    Issue #1516: Surviving ChildProcess handles indicate a bug — a leaked /bin/sh
  //    child can continue executing (making commits, pushing to GitHub) after we've
  //    declared completion. Instead of silently killing them (which hides root causes),
  //    we log an error so each occurrence is investigated and the root cause is fixed.
  //    The process group kill in lib/agents/tools/claude.mjs (killProcessTree) should have already
  //    terminated all children; if any survive, that's a bug we need to know about.
  try {
    for (const handle of process._getActiveHandles()) {
      if (handle?.constructor?.name === 'ChildProcess') {
        // Issue #1516: Report surviving child processes as errors instead of killing them.
        // This surfaces the root cause for investigation rather than hiding it.
        const detail = [handle.pid != null ? `pid=${handle.pid}` : null, handle.spawnfile ? `file=${handle.spawnfile}` : null, handle.killed ? 'killed=true' : 'killed=false'].filter(Boolean).join(', ');
        const errorMsg = `❌ ERROR: Surviving ChildProcess detected at exit (${detail}). This indicates a leaked process that was not properly terminated. Investigate the root cause — do NOT suppress this error by killing the process. (Issue #1516)`;
        if (logFunction) {
          await logFunction(errorMsg, { level: 'error' });
        } else {
          console.error(errorMsg);
        }
        // Still unref so Node.js can exit, but do NOT kill — let the OS process
        // continue so its effects are visible and the root cause can be diagnosed.
        if (typeof handle.unref === 'function') {
          handle.unref();
        }
      }
    }
  } catch {
    // _getActiveHandles is a private V8 API — safe to ignore
  }

  // 4. Unref stdout/stderr on non-TTY descriptors.
  //    On a TTY these are already non-blocking; on pipes/redirects they keep the loop alive.
  try {
    if (process.stdout && !process.stdout.isTTY && typeof process.stdout.unref === 'function') {
      process.stdout.unref();
    }
    if (process.stderr && !process.stderr.isTTY && typeof process.stderr.unref === 'function') {
      process.stderr.unref();
    }
  } catch {
    // Ignore
  }
};

/**
 * Log active handles and requests for diagnostics.
 * Always logs if there are unexpected handles (not just in verbose mode),
 * treating lingering handles as a warning-level signal.
 *
 * @param {Function|null} log - Optional logging function; falls back to console.warn
 */
export const logActiveHandles = async (log = null) => {
  try {
    const handles = process._getActiveHandles();
    const requests = process._getActiveRequests();
    if (handles.length === 0 && requests.length === 0) return;

    const emit = log || (msg => console.warn(msg));
    await emit(`\n🔍 Active Node.js handles at exit (${handles.length} handles, ${requests.length} requests):`);
    for (const h of handles) {
      const name = h.constructor?.name || typeof h;
      // Extra detail for streams: show fd and path/remoteAddress if available
      const detail = [h.fd != null ? `fd=${h.fd}` : null, h.path ? `path=${h.path}` : null, h.remoteAddress ? `remote=${h.remoteAddress}:${h.remotePort}` : null, h.pid != null ? `pid=${h.pid}` : null, h.spawnfile ? `file=${h.spawnfile}` : null].filter(Boolean).join(', ');
      await emit(`   Handle: ${name}${detail ? ` (${detail})` : ''}`);
    }
    for (const r of requests) {
      await emit(`   Request: ${r.constructor?.name || typeof r}`);
    }
  } catch {
    // _getActiveHandles is a private V8 API — safe to ignore if unavailable
  }
};

/**
 * Safe exit function that ensures log path is shown
 *
 * @param {number} code - Process exit code
 * @param {string} reason - Human-readable exit reason
 * @param {object} [options]
 * @param {boolean} [options.skipPreExit=false] - Issue #1823: skip the pre-exit failure notifier
 *   (e.g. on graceful shutdown, which is NOT a failure and must not post a "solver failed" comment).
 * @param {string|null} [options.failureActionSection=null] - Optional prebuilt user-facing recovery
 *   guidance for the pre-exit notifier.
 * @param {boolean} [options.warning=false] - Issue #3211: a non-zero code that is an outcome, not
 *   a failure (solve's "finished without changes"), is shown with ⚠️ instead of ❌.
 */
export const safeExit = async (code = 0, reason = 'Process completed', { skipPreExit = false, failureActionSection = null, warning = false } = {}) => {
  // Issue #2117: every best-effort step below is diagnostic housekeeping. It may
  // fail, but it must never change the exit code the caller asked for — neither
  // by masking a failure nor by turning a success into an uncaught exception.
  await runRunEndHookOnce({ code, reason });
  try {
    await showExitMessage(reason, code, warning);
  } catch (error) {
    console.warn(`⚠️  Could not show exit message: ${error?.message || error}`);
  }

  // Issue #2324: the synchronous runtime exit hook cannot await server shutdown
  // and runs after leaked-child diagnostics. Finish owned runtimes while async
  // work is still possible, on successful tasks and on early tool failures.
  try {
    await (await import('../formal-ai/runtime.mjs')).stopFormalAiRuntimes();
  } catch (error) {
    console.warn(`⚠️  Could not stop Formal AI runtimes: ${error?.message || error}`);
  }
  // Issue #2090: collect the working session that is still uncollected (and the
  // log tail produced after it) before the process goes away.
  try {
    await finalizeActiveDevelopmentLog({ force: true });
  } catch {
    // Best-effort finalization must never change the selected process exit.
  }

  if (!skipPreExit && code !== 0 && preExitFunction && !preExitHandlerRan) {
    preExitHandlerRan = true;
    try {
      await preExitFunction({ code, reason, failureActionSection });
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      if (logFunction) {
        await logFunction(`⚠️  Pre-exit handler failed: ${message}`, { level: 'warning' });
      } else {
        console.warn(`⚠️  Pre-exit handler failed: ${message}`);
      }
    }
  }

  // Issue #1431: Drain/unref active handles so the event loop exits naturally.
  // This resolves the root causes of dangling ReadStream (stdin), Socket (undici),
  // ChildProcess (command-stream), and WriteStream (stdout/stderr) handles.
  try {
    await drainHandles();
  } catch {
    // Best-effort handle draining must never change the selected process exit.
  }

  // Close Sentry to flush any pending events and allow the process to exit cleanly.
  // Use Promise.race with a hard timeout to guarantee sentry.close() never hangs
  // indefinitely — the 2000ms hint passed to sentry.close() is forwarded to internal
  // flush logic, but the outer Promise itself has no built-in deadline, so we enforce one.
  try {
    const sentry = await getSentry();
    if (sentry && sentry.close) {
      await Promise.race([
        sentry.close(2000),
        new Promise(resolve => setTimeout(resolve, 3000)), // hard 3s deadline
      ]);
    }
  } catch {
    // Ignore Sentry.close() errors - exit anyway
  }

  await Promise.all([flushOutput(process.stdout), flushOutput(process.stderr)]);
  process.exit(code);
};

/**
 * Install global exit handlers to ensure log path is always shown
 */
export const installGlobalExitHandlers = ({ handleProcessErrors = true } = {}) => {
  // Handle normal exit
  process.on('exit', code => {
    // Synchronous fallback - can't use async here
    if (!exitMessageShown && getLogPathFunction) {
      try {
        // Try to get the current log path synchronously if possible
        const currentLogPath = getLogPathFunction();
        if (currentLogPath && typeof currentLogPath === 'string') {
          console.log('');
          if (code === 0) {
            console.log('✅ Process completed');
          } else {
            console.log(`❌ Process exited with code ${code}`);
          }
          console.log(`📁 Full log file: ${currentLogPath}`);
        }
      } catch {
        // If we can't get the log path synchronously, skip showing it
      }
    }
  });

  // Handle SIGINT (CTRL+C)
  process.on('SIGINT', async () => {
    // Issue #1823: If an external graceful-shutdown owner is registered, stand down.
    // That owner (e.g. hive's gracefulShutdown) is responsible for waiting for in-progress
    // work and exiting via safeExit(). Calling process.exit(130) here would race with it
    // and cut the wait short — the root cause of the premature shutdown.
    if (signalHandlingDelegated) {
      return;
    }
    // Issue #1823: With --do-not-shutdown-in-the-middle-of-working-session, defer shutdown while
    // an AI working session is in progress so the AI tool is never aborted mid-run.
    if (isWorkingSessionFlagEnabled() && isWorkingSessionActive()) {
      const { first } = requestWorkingSessionShutdown('SIGINT');
      if (first) {
        if (logFunction) {
          await logFunction('\n⚠️  Shutdown requested (CTRL+C). Finishing the current AI working session, then auto-committing and stopping. Press CTRL+C again to force-stop now.', { level: 'warning' });
        }
        return; // defer — solve will auto-commit + exit once the session ends
      }
      // Second interrupt → operator insists. Force-kill the AI child group, then fall through to
      // auto-commit + exit below.
      if (logFunction) {
        await logFunction('\n⚠️  Second interrupt — force-stopping the AI working session now.', { level: 'warning' });
      }
      try {
        forceKillWorkingSessionChildren();
      } catch {
        // ignore — child may already be gone
      }
    }
    markShutdownInProgress('SIGINT'); // Issue #4048
    // Run interrupt handler first (auto-commit, log upload, etc.) — guard against double invocation
    if (interruptFunction && !interruptHandlerRan) {
      interruptHandlerRan = true;
      try {
        await interruptFunction('SIGINT');
      } catch {
        // Ignore interrupt handler errors
      }
    }
    if (cleanupFunction) {
      try {
        await cleanupFunction();
      } catch {
        // Ignore cleanup errors on signal
      }
    }
    await showExitMessage('Interrupted (CTRL+C)', 130);
    try {
      const sentry = await getSentry();
      if (sentry && sentry.close) {
        await Promise.race([sentry.close(2000), new Promise(resolve => setTimeout(resolve, 3000))]);
      }
    } catch {
      // Ignore Sentry.close() errors
    }
    process.exit(130);
  });

  // Handle SIGTERM
  process.on('SIGTERM', async () => {
    // Issue #1823: Stand down when an external graceful-shutdown owner is registered.
    if (signalHandlingDelegated) {
      return;
    }
    // Issue #1823: hive forwards the operator's CTRL+C to each /solve worker as SIGTERM (which
    // command-stream ignores). With --do-not-shutdown-in-the-middle-of-working-session, defer
    // shutdown while an AI working session is in progress so the AI tool finishes its turn.
    if (isWorkingSessionFlagEnabled() && isWorkingSessionActive()) {
      const { first } = requestWorkingSessionShutdown('SIGTERM');
      if (first) {
        if (logFunction) {
          await logFunction('\n⚠️  Shutdown requested. Finishing the current AI working session, then auto-committing and stopping. Send the signal again to force-stop now.', { level: 'warning' });
        }
        return; // defer — solve will auto-commit + exit once the session ends
      }
      if (logFunction) {
        await logFunction('\n⚠️  Second signal — force-stopping the AI working session now.', { level: 'warning' });
      }
      try {
        forceKillWorkingSessionChildren();
      } catch {
        // ignore — child may already be gone
      }
    }
    // Issue #1823: Auto-commit uncommitted changes on SIGTERM too (previously only SIGINT did).
    // This ensures graceful shutdown preserves work in ALL signal paths.
    markShutdownInProgress('SIGTERM'); // Issue #4048
    if (interruptFunction && !interruptHandlerRan) {
      interruptHandlerRan = true;
      try {
        await interruptFunction('SIGTERM');
      } catch {
        // Ignore interrupt handler errors
      }
    }
    if (cleanupFunction) {
      try {
        await cleanupFunction();
      } catch {
        // Ignore cleanup errors on signal
      }
    }
    await showExitMessage('Terminated', 143);
    try {
      const sentry = await getSentry();
      if (sentry && sentry.close) {
        await Promise.race([sentry.close(2000), new Promise(resolve => setTimeout(resolve, 3000))]);
      }
    } catch {
      // Ignore Sentry.close() errors
    }
    process.exit(143);
  });

  if (handleProcessErrors) {
    // Handle uncaught exceptions
    process.on('uncaughtException', async error => {
      if (cleanupFunction) {
        try {
          await cleanupFunction();
        } catch {
          // Ignore cleanup errors on exception
        }
      }
      if (logFunction) {
        await logFunction(`\n❌ Uncaught Exception: ${error.message}`, { level: 'error' });
      }
      await showExitMessage('Uncaught exception occurred', 1);
      try {
        const sentry = await getSentry();
        if (sentry && sentry.close) {
          await Promise.race([sentry.close(2000), new Promise(resolve => setTimeout(resolve, 3000))]);
        }
      } catch {
        // Ignore Sentry.close() errors
      }
      process.exit(1);
    });

    // Handle unhandled rejections
    process.on('unhandledRejection', async reason => {
      if (cleanupFunction) {
        try {
          await cleanupFunction();
        } catch {
          // Ignore cleanup errors on rejection
        }
      }
      if (logFunction) {
        await logFunction(`\n❌ Unhandled Rejection: ${reason}`, { level: 'error' });
      }
      await showExitMessage('Unhandled rejection occurred', 1);
      try {
        const sentry = await getSentry();
        if (sentry && sentry.close) {
          await Promise.race([sentry.close(2000), new Promise(resolve => setTimeout(resolve, 3000))]);
        }
      } catch {
        // Ignore Sentry.close() errors
      }
      process.exit(1);
    });
  }
};

/**
 * Reset the exit message flag (useful for testing)
 */
export const resetExitHandler = () => {
  exitMessageShown = false;
  runEndHookRan = false;
  interruptHandlerRan = false;
  signalHandlingDelegated = false;
};
