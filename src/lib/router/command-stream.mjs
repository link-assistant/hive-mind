import { confirmToolStart } from '../../recovery/tool-start.mjs';
import { assertRouterTaskAuthentication, formatRouterAuthViolation, isRouterAuthGuardRequired, startRouterAuthGuard } from './auth-guard.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import { createNetworkRetryWindow } from '../network/retry-window.mjs';
import { collectErrorText } from '../runtime/errors/transient-errors.mjs';

export async function isConnectionProbeInterruption(error) {
  if (error?.routerAuthViolation || error?.name === 'AbortError') return false;
  const { classifyRetryableError } = await import('../agents/tools/runtime/retry.mjs');
  return classifyRetryableError(collectErrorText(error)).network === true;
}

/** Preserve ordinary command tags; selected probes receive the admitted env. */
export function createRouterConnectionRunner({ $, tool, useRouter = false, log, env, sleep = wait, networkRetryBudgetMs }) {
  const probe = async (strings, ...values) => {
    const nativeEnv = { ...(env ? env() : process.env), ...(useRouter ? { HIVE_MIND_USE_ROUTER: '1' } : {}) };
    assertRouterTaskAuthentication({ tool, env: nativeEnv });
    const selected = isRouterAuthGuardRequired(nativeEnv);
    const launch = $({ env: nativeEnv, captureLimit: 1024 * 1024, cleanupWorkers: tool === 'opencode' });
    const command = launch(strings, ...values);
    const completed = async () => {
      const reply = await command;
      if (['stdout', 'stderr'].some(key => ['truncated', 'incomplete', 'failed'].includes(reply?.captureStatus?.[key]))) throw Object.assign(new Error('Connection probe output incomplete'), { code: 'PROBE_CAPTURE_INCOMPLETE' });
      return reply;
    };
    if (!selected) return await completed();
    const monitored = streamWithRouterAuthenticationGuard({ command, tool, env: nativeEnv, log });
    if (await monitored.first) throw await monitored.close({ cancel: true });
    let result;
    let error;
    let failed = false;
    try {
      result = await completed();
    } catch (caught) {
      failed = true;
      error = caught;
    }
    const refusal = await monitored.close({ cancel: failed });
    if (refusal) throw refusal;
    if (failed) throw error;
    return result;
  };

  return async (strings, ...values) => {
    if (strings.at(-1).trimEnd().endsWith('--version')) return probe(strings, ...values);
    const window = createNetworkRetryWindow({ networkRetryBudgetMs });
    for (let attempt = 1; ; attempt++) {
      // Rebuild and recheck credentials for every launch, even after a long outage.
      let result;
      let threw = false;
      try {
        result = await probe(strings, ...values);
        if (!(result?.code ?? result?.exitCode)) return result;
      } catch (error) {
        result = error;
        threw = true;
      }
      const delay = (await isConnectionProbeInterruption(result)) ? window.next(attempt) : null;
      if (delay !== null) {
        await log?.(`⚠️ ${tool} connection check interrupted. Retrying in ${delay} ms.`, { level: 'warning' });
        await sleep(delay);
        if (!window.expired()) continue;
      }
      if (threw) throw result;
      return result;
    }
  };
}

/** Async iterator cleanup cannot replace an error thrown by its consumer. */
export function resolveRouterAuthenticationError(error, options) {
  if (error.routerAuthViolation) return error;
  try {
    assertRouterTaskAuthentication(options);
  } catch (authenticationError) {
    return authenticationError;
  }
  return null;
}

async function streamFailure(command, cause) {
  let childExit;
  let observationError;
  try {
    childExit = await command.waitForExit?.();
  } catch (error) {
    observationError = error;
  }
  const code = Number.isInteger(childExit?.code) ? childExit.code : 'unknown';
  return Object.assign(new Error(`Command stream failed (child exit ${code})`, { cause }), { code: 'COMMAND_STREAM_FAILED', childExit, observationError });
}

/** Arm before any post-command await; close also covers unconsumed output. */
export function streamWithRouterAuthenticationGuard({ command, tool, env, cwd, log, cancelCommand = runner => runner.kill?.('SIGKILL') }) {
  // command-stream can emit a synthetic exit before rejecting its own
  // completion promise. Observe eagerly, including lazy stream startup.
  let completion;
  const observe = () => {
    if (!completion && command.promise)
      completion = command.promise.then(
        () => null,
        cause => ({ cause })
      );
  };
  observe();
  let stopping = Promise.resolve();
  let stopRequested = false;
  let completed = false;
  const stopCommand = () => {
    if (!stopRequested) {
      stopRequested = true;
      stopping = Promise.resolve().then(() => cancelCommand(command));
    }
    return stopping;
  };
  const guard = startRouterAuthGuard({
    tool,
    env,
    cwd,
    log,
    onViolation: stopCommand,
  });
  const close = async ({ cancel = false } = {}) => {
    await guard.check();
    if (cancel && !completed) stopCommand();
    await stopping.catch(() => {});
    guard.stop();
    return guard.violation ? Object.assign(new Error(formatRouterAuthViolation(guard.violation)), { code: 'ROUTER_AUTH_VIOLATION', routerAuthViolation: guard.violation }) : null;
  };
  const stream = (async function* () {
    let iterator;
    try {
      await guard.first;
      if (!guard.violation) {
        const output = command.stream();
        iterator = output[Symbol.asyncIterator]?.() ?? output[Symbol.iterator]();
        let terminal;
        for (;;) {
          const pending = iterator.next();
          observe();
          const next = await pending;
          observe();
          if (next.done) break;
          if (next.value?.type === 'exit') {
            terminal ??= next.value;
            continue;
          }
          if (next.value?.type === 'stdout' || next.value?.type === 'stderr') {
            const confirmation = confirmToolStart();
            if (confirmation) await confirmation;
          }
          yield next.value;
        }
        completed = true;
        const failure = await completion;
        if (failure) throw await streamFailure(command, failure.cause);
        if (terminal) yield terminal;
      }
    } catch (cause) {
      // In 4.1 capture can reject the iterator itself after native exit.
      // Preserve the OS result without cancelling a completed child.
      if (cause?.name !== 'CaptureError' || !cause.result) throw cause;
      completed = true;
      throw await streamFailure(command, cause);
    } finally {
      // Cancel before returning the underlying iterator. command-stream can
      // kill the shell on return, reparenting any still-live PTY subprocesses.
      const error = await close({ cancel: !completed });
      if (!completed) await iterator?.return?.();
      // Refuse even when the consumer returns early or an ordinary stream fails.
      // eslint-disable-next-line no-unsafe-finally
      if (error) throw error;
    }
  })();
  return Object.assign(stream, { close, first: guard.first });
}
