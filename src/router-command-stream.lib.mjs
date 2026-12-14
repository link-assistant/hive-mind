import { assertRouterTaskAuthentication, formatRouterAuthViolation, isRouterAuthGuardRequired, startRouterAuthGuard } from './router-auth-guard.lib.mjs';

/** Preserve ordinary command tags; selected probes receive the admitted env. */
export function createRouterConnectionRunner({ $, tool, useRouter = false, log, env }) {
  return async (strings, ...values) => {
    const nativeEnv = { ...(env ? env() : process.env), ...(useRouter ? { HIVE_MIND_USE_ROUTER: '1' } : {}) };
    assertRouterTaskAuthentication({ tool, env: nativeEnv });
    const selected = isRouterAuthGuardRequired(nativeEnv);
    const launch = selected || env ? $({ env: nativeEnv }) : $;
    const command = launch(strings, ...values);
    if (!selected) return await command;
    const monitored = streamWithRouterAuthenticationGuard({ command, tool, env: nativeEnv, log });
    if (await monitored.first) throw await monitored.close({ cancel: true });
    let result;
    let error;
    let failed = false;
    try {
      result = await command;
    } catch (caught) {
      failed = true;
      error = caught;
    }
    const refusal = await monitored.close({ cancel: failed });
    if (refusal) throw refusal;
    if (failed) throw error;
    return result;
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

/** Arm before any post-command await; close also covers unconsumed output. */
export function streamWithRouterAuthenticationGuard({ command, tool, env, cwd, log, cancelCommand = runner => runner.kill?.('SIGKILL') }) {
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
        for (;;) {
          const next = await iterator.next();
          if (next.done) break;
          yield next.value;
        }
        completed = true;
      }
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
