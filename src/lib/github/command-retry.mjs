import { sanitizeTerminalText } from '../logging/sanitize/credential-sanitization-core.mjs';
import { interruptibleDelay } from '../runtime/interruptible-sleep.mjs';
import { retryGitHubOperation } from './operation-retry.mjs';

// Inject the shared logger and clock so the retry layer can load without
// importing the application bootstrap (which also exports these wrappers).
export function createCommandRetries({ log, sleep }) {
  /**
   * Retry a GitHub CLI / API operation with exponential backoff on transient network errors.
   * Unlike the generic `retry()`, this function:
   * - Retries on transient network errors (TCP reset, TLS timeout, etc.)
   * - Retries on GitHub API rate-limit errors, sleeping until reset + buffer + jitter
   *   (issue #1726 — see src/lib/github/rate-limit.mjs)
   * - Immediately rethrows non-transient errors (404, 403 non-rate-limit, auth failures)
   * - Logs stderr to the log file when a command fails (fixing terminal/log parity)
   *
   * Issue #1536: Most gh commands had no retry logic, causing solve to abort on
   * intermittent network issues.
   * Issue #1726: Rate limit errors silently surfaced as command failure with no retry,
   *              causing the merge subsystem to swallow them as "no workflows found".
   *
   * @param {Function} fn - Async function to execute (should call gh CLI or GitHub API)
   * @param {Object} [options] - Options
   * @param {number} [options.maxAttempts=3] - Maximum number of attempts
   * @param {number} [options.delay=1000] - Initial delay between retries in ms
   * @param {number} [options.backoff=2] - Backoff multiplier
   * @param {string} [options.label='gh command'] - Label for log messages
   * @param {boolean} [options.retryTruncatedReply=false] - `fn` only reads; also retry GitHub's lost reply body (issue #4149)
   * @returns {Promise<*>} Result of successful function execution
   * @throws {Error} Last error if all attempts fail or error is non-transient
   */
  const ghRetry = async (fn, options = {}) => {
    const { maxAttempts = 3, delay = 1000, backoff = 2, label = 'gh command', retryTruncatedReply } = options;
    return retryGitHubOperation(fn, { label, noun: '', maxAttempts, networkMaxAttempts: options.maxAttempts ?? Infinity, networkRetryBudgetMs: options.networkRetryBudgetMs, signal: options.signal, delayMs: delay, backoff, sharedBudget: true, retryTruncatedReply, sleep, log: retryLog(log), rateLimit: await sharedBudgetRateLimit(label, options.signal) });
  };

  /**
   * The historical `ghRetry`/`ghCmdRetry` rate-limit policy: wait for the reset
   * window, counting the wait against the same attempt budget.
   *
   * @param {string} label
   */
  const sharedBudgetRateLimit = async (label, signal) => {
    const { isRateLimitError, parseRateLimitReset, fetchNextRateLimitReset, computeRateLimitWait } = await import('./rate-limit.mjs');
    return {
      isRateLimited: isRateLimitError,
      wait: async (failure, attempt, maxAttempts) => {
        const reset = parseRateLimitReset(failure) || (await fetchNextRateLimitReset());
        const { waitMs, deadline, bufferMs, jitterMs } = computeRateLimitWait(reset);
        const resetSummary = reset ? `reset at ${reset.toISOString()}` : 'reset time unknown';
        await log(`⏳ ${label}: GitHub API rate limit hit (attempt ${attempt}/${maxAttempts}). Waiting ${Math.round(waitMs / 60000)} min (${resetSummary}; buffer ${Math.round(bufferMs / 60000)} min + jitter ${Math.round(jitterMs / 1000)}s) until ${deadline.toISOString()}.`, { level: 'warn' });
        if (signal) await interruptibleDelay(waitMs, { signal });
        else await sleep(waitMs);
      },
    };
  };

  /**
   * Adapt this module's `log(message, { level, verbose })` to the
   * `retryGitHubOperation` logger contract.
   *
   * @param {Function} logFn
   */
  const retryLog =
    logFn =>
    (message, { level } = {}) =>
      level === 'verbose' ? logFn(message, { verbose: true }) : logFn(message, { level: level === 'error' ? 'error' : 'warn' });

  /** `ghCmdRetry`/`gitCmdRetry` contract: anything but `code === 0` is a failure. */
  const isNonZeroResult = result => result?.code !== 0;

  /**
   * Execute a command-stream `$` call with retry on transient network errors.
   * This wraps the pattern: call $`gh ...`, check exit code, handle errors.
   * On failure, stderr is logged to the log file (fixing terminal/log parity from issue #1536).
   *
   * @param {Function} cmdFn - Function that returns a command-stream result (e.g., () => $`gh api ...`)
   * @param {Object} [options] - Options
   * @param {number} [options.maxAttempts=3] - Maximum number of attempts
   * @param {number} [options.delay=1000] - Initial delay between retries in ms
   * @param {number} [options.backoff=2] - Backoff multiplier
   * @param {string} [options.label='gh command'] - Label for log messages
   * @param {boolean} [options.retryTruncatedReply=false] - the command only reads; also retry GitHub's lost reply body (issue #4149)
   * @returns {Promise<{stdout: string, stderr: string, code: number}>} Command result
   */
  const ghCmdRetry = async (cmdFn, options = {}) => {
    const { maxAttempts = 3, delay = 1000, backoff = 2, label = 'gh command', retryTruncatedReply } = options;
    return retryGitHubOperation(cmdFn, {
      label,
      noun: '',
      // Issue #4149: set by callers whose command only reads.
      retryTruncatedReply,
      maxAttempts,
      networkMaxAttempts: options.maxAttempts ?? Infinity,
      networkRetryBudgetMs: options.networkRetryBudgetMs,
      signal: options.signal,
      delayMs: delay,
      backoff,
      sharedBudget: true,
      isFailedResult: isNonZeroResult,
      sleep,
      log: retryLog(log),
      rateLimit: await sharedBudgetRateLimit(label, options.signal),
      // Log stderr to log file for parity (issue #1536)
      afterAttempt: async ({ outcome, threw }) => {
        const stderr = threw ? '' : outcome?.stderr?.toString().trim();
        if (stderr && outcome.code !== 0) await log(`   [stderr] ${sanitizeTerminalText(stderr)}`, { level: 'warn' });
      },
    });
  };

  /**
   * Execute a git command-stream `$` call with retry on transient transport
   * errors. The git analogue of `ghCmdRetry`.
   *
   * Issue #2168: `gh` calls have been retry-wrapped since #1536/#1726/#1756, but
   * the network-facing *git* operations (`git push`, `git fetch`, `git clone`)
   * were still single-shot — a dropped pack transfer or a GitHub 5xx on the
   * smart-HTTP endpoint aborted the run exactly like the GraphQL error did.
   *
   * Semantics match `ghCmdRetry` deliberately so call sites need only wrap the
   * existing expression in a thunk: the resolved command-stream result object is
   * returned unchanged for success, for non-transient failures, and for the
   * final attempt. Nothing throws that would not have thrown before.
   *
   * Retries are only issued for errors classified as transient by
   * `src/lib/runtime/errors/transient-errors.mjs`, so genuinely terminal outcomes
   * (`non-fast-forward`, `Permission ... denied`, `repository is archived`)
   * still surface immediately and keep their existing dedicated handling.
   *
   * @param {Function} cmdFn - Thunk returning a command-stream result, e.g. `() => $({ cwd })\`git push origin main\``
   * @param {Object} [options]
   * @param {number} [options.maxAttempts] - Maximum number of attempts (default `retryLimits.maxGitRetries`)
   * @param {number} [options.delay=2000] - Initial delay between retries in ms
   * @param {number} [options.backoff] - Backoff multiplier (default `retryLimits.retryBackoffMultiplier`)
   * @param {string} [options.label='git command'] - Label for log messages
   * @returns {Promise<{stdout: *, stderr: *, code: number}>} Command result
   */
  const gitCmdRetry = async (cmdFn, options = {}) => {
    const { retryLimits, networkAttemptLimit } = await import('../runtime/errors/retry-config.mjs');
    const { maxAttempts = retryLimits.maxGitRetries, delay = 2000, backoff = retryLimits.retryBackoffMultiplier, label = 'git command', log: logFn = log } = options;
    // `2>&1` is the prevailing idiom at these call sites, so the diagnosis text
    // can be on either stream - `describeTransientError` reads both.
    return retryGitHubOperation(cmdFn, {
      label,
      noun: 'git',
      write: options.write ?? (options.retryTruncatedReply === false || /push/i.test(label)),
      maxAttempts,
      networkMaxAttempts: options.maxAttempts ?? networkAttemptLimit('maxGitRetries'),
      networkRetryBudgetMs: options.networkRetryBudgetMs,
      signal: options.signal,
      delayMs: delay,
      backoff,
      sharedBudget: true,
      isFailedResult: isNonZeroResult,
      sleep,
      log: retryLog(logFn),
      beforeRetry: async ({ description }) => {
        // Issue #2192: GitHub rejected the request because it arrived
        // *unauthenticated*. Waiting does not change that, so authenticate the
        // transport (repairing the gh state if needed) before the next attempt.
        if (description.category === 'github-anonymous-rate-limit') {
          const { ensureAuthenticatedGitTransport } = await import('./repositories/git-auth-transport.mjs');
          if (options.signal?.aborted) throw options.signal.reason ?? new globalThis.DOMException('Operation cancelled', 'AbortError');
          await ensureAuthenticatedGitTransport({ log: logFn, repair: true, reason: `${label} rejected as unauthenticated` });
        }
      },
    });
  };

  return { ghRetry, ghCmdRetry, gitCmdRetry };
}
