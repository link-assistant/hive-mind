/** Release scripts only. Keep blocking child processes outside all bot imports. */
import { execSync } from 'node:child_process';
import { classifyGitHubCommand, createRetryPolicy, defaultLog } from './operation-retry.mjs';

const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Synchronous twin of {@link retryGitHubOperation} for `execSync` callers
 * (release scripts that run before anything async is available). Same policy
 * and log lines; no rate-limit wait or async hooks.
 *
 * @template T
 * @param {() => T} fn - may throw or return a failed command result.
 * @param {object} [options] - `label`, `noun`, `maxAttempts`, `delayMs`, `backoff`, `log`, `sleep` (sync).
 * @returns {T}
 */
export const retryGitHubOperationSync = (fn, options = {}) => {
  const policy = createRetryPolicy(options);
  const { sleep = sleepSync, log = defaultLog } = options;
  for (;;) {
    policy.startAttempt();
    let outcome;
    let error;
    let threw = false;
    try {
      outcome = fn();
    } catch (caught) {
      threw = true;
      error = caught;
    }
    const step = policy.decide({ outcome, error, threw, rateLimit: null });
    if (step.message) log(step.message, step.meta);
    if (step.action === 'return') return outcome;
    if (step.action === 'settle') {
      if (threw) throw error;
      return outcome;
    }
    log(step.retryMessage, step.retryMeta);
    policy.checkCancellation();
    sleep(step.waitMs);
    if (step.transport && policy.expired()) {
      if (threw) throw error;
      return outcome;
    }
  }
};

/**
 * `execSync(command)` for a shell command line, retried when it is a GitHub
 * operation. stderr is piped (and echoed) rather than inherited, because the
 * classifier can only recognise a transient fault it can read.
 *
 * @param {string} command
 * @param {import('node:child_process').ExecSyncOptions} [execOptions]
 * @param {object} [retryOptions] - forwarded to {@link retryGitHubOperationSync}.
 */
export const execSyncWithRetry = (command, execOptions = {}, retryOptions = {}) => {
  const run = () => {
    const stdio = execOptions.stdio === 'inherit' ? ['inherit', 'inherit', 'pipe'] : execOptions.stdio;
    try {
      return execSync(command, { ...execOptions, stdio });
    } catch (error) {
      if (execOptions.stdio === 'inherit' && error?.stderr?.length) process.stderr.write(error.stderr);
      throw error;
    }
  };
  const operation = classifyGitHubCommand(command);
  if (!operation) return run();

  return retryGitHubOperationSync(run, { label: operation.label, noun: operation.tool === 'git' ? 'git' : 'network', retryTruncatedReply: operation.readOnly, ...retryOptions });
};
