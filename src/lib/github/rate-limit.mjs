#!/usr/bin/env node
import { checkTaskStop } from '../cli/tasks/pause-marker.mjs';

/**
 * GitHub API rate-limit detection and retry utilities.
 *
 * Issue #1726: Hosted runners hit GitHub's 5,000/hr core API quota and bubble
 * the failure up as a generic 403/HTTP error. The wrappers in lib.mjs only
 * recognise transient TCP/TLS faults; rate-limit responses fell through and
 * crashed callers (or worse, were silently swallowed in the merge subsystem
 * making it look like "no workflows / no checks" — see
 * src/lib/github/merge/merge.mjs:getActiveRepoWorkflows in the original log).
 *
 * The retry policy required by the issue:
 *   wait = (resetTimestamp - now) + bufferMs (10 min) + random(jitterMs) (0-5 min)
 *
 * `bufferMs` and `jitterMs` already exist in src/lib/runtime/errors/retry-config.mjs#limitReset
 * (added in #1236 for Claude limit waits) so we re-use them rather than
 * duplicate constants.
 */
import { interruptibleDelay } from '../runtime/interruptible-sleep.mjs';
import { promisify } from 'node:util';
import { exec as execCb } from 'node:child_process';

import { limitReset, retryLimits, networkAttemptLimit } from '../runtime/errors/retry-config.mjs';
import { boundedProbe } from '../runtime/probe-deadline.mjs';
import { withTarget } from '../git-hosting/context.mjs';
import { runShell, runTemplate } from '../git-hosting/routing.mjs';
import { GITHUB_RETRY_WRAPPED, classifyGitHubCommand, isGitHubRetryWrapped, retryGitHubOperation, wrapRunnerWithTransientRetry } from './operation-retry.mjs';
import { sanitizeCredentialText } from '../logging/sanitize/credential-sanitization-core.mjs';
import { hasNetworkEof, collectErrorText, isTransientNetworkError, GITHUB_SERVER_TRANSIENT_PATTERNS } from '../runtime/errors/transient-errors.mjs';

const exec = promisify(execCb);

const GITHUB_RATE_LIMIT_USAGE_RESOURCES = ['core', 'graphql', 'search'];
const RATE_LIMIT_PATTERNS = ['api rate limit exceeded', 'rate limit exceeded', 'you have exceeded a secondary rate limit', 'secondary rate limit', 'abuse detection', 'was submitted too quickly'];

const githubRateLimitLogging = {
  enabled: false,
  log: null,
  fetchUsage: null,
  lastUsageByResource: null,
};

/**
 * Detect whether `error` represents a GitHub rate-limit response.
 * Recognises both primary (5,000/hr) and secondary (abuse-detection) forms.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export const isRateLimitError = error => {
  const text = collectErrorText(error).toLowerCase();
  if (!text) return false;
  return RATE_LIMIT_PATTERNS.some(pattern => text.includes(pattern));
};

/**
 * Extract a `Date` for when the rate-limit window resets, in priority order:
 *   1. `X-RateLimit-Reset` header value (Unix epoch seconds) embedded in the
 *      error text — `gh` prints headers when --include is used and graphql
 *      surfaces them in the error body.
 *   2. `Retry-After` header (seconds from now).
 *   3. None — caller falls back to a polled `gh api rate_limit` lookup.
 *
 * @param {unknown} error
 * @returns {Date|null}
 */
export const parseRateLimitReset = error => {
  const text = collectErrorText(error);
  if (!text) return null;

  const resetMatch = text.match(/x-ratelimit-reset:\s*(\d+)/i);
  if (resetMatch) {
    const epochSeconds = Number(resetMatch[1]);
    if (Number.isFinite(epochSeconds) && epochSeconds > 0) {
      return new Date(epochSeconds * 1000);
    }
  }

  const retryAfterMatch = text.match(/retry-after:\s*(\d+)/i);
  if (retryAfterMatch) {
    const seconds = Number(retryAfterMatch[1]);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return new Date(Date.now() + seconds * 1000);
    }
  }

  return null;
};

// This probe supports the rate-limit wrapper. Use the transport-only
// retry driver here to avoid recursively logging another rate-limit request.
const readRateLimit = (networkMaxAttempts = Infinity) => retryGitHubOperation(() => runShell(exec, 'gh api rate_limit', { timeout: 60_000 }), { label: 'gh api rate_limit', maxAttempts: 2, networkMaxAttempts, retryTruncatedReply: true });

/**
 * Ask `gh api rate_limit` directly when the error didn't carry a reset header.
 * Returns the most-restrictive (soonest) reset time across the resources we
 * touch (core, search, graphql) so we don't resume into a still-throttled
 * bucket.
 *
 * @returns {Promise<Date|null>}
 */
export const fetchNextRateLimitReset = async () => {
  try {
    const { stdout } = await readRateLimit();
    const data = JSON.parse(stdout);
    const resources = data?.resources || {};
    const candidates = [];
    for (const key of ['core', 'graphql', 'search']) {
      const r = resources[key];
      if (r && Number.isFinite(r.reset) && r.remaining === 0) {
        candidates.push(r.reset);
      }
    }
    if (candidates.length === 0) return null;
    const soonestEpoch = Math.min(...candidates);
    return new Date(soonestEpoch * 1000);
  } catch {
    return null;
  }
};

const toFiniteNumber = value => {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const normalizeRateLimitUsageEntry = (resource, entry) => {
  if (!resource || !entry) return null;
  const limit = toFiniteNumber(entry.limit);
  const used = toFiniteNumber(entry.used);
  const remaining = toFiniteNumber(entry.remaining);
  const reset = toFiniteNumber(entry.reset);
  if (limit === null || used === null || remaining === null) return null;
  return {
    resource,
    limit,
    used,
    remaining,
    reset,
    resetDate: reset === null ? null : new Date(reset * 1000),
  };
};

/**
 * Fetch the current GitHub API usage buckets we commonly exercise via `gh`.
 * This intentionally calls `gh api rate_limit` directly so the logging probe
 * does not recursively pass through the retry/logging wrapper it supports.
 *
 * @returns {Promise<Array<{resource: string, limit: number, used: number, remaining: number, reset: number|null, resetDate: Date|null}>>}
 */
export const fetchGitHubRateLimitUsage = async () => {
  try {
    // Optional telemetry runs inside the active request's retry loop.
    // Avoid starting a second network window for every failed attempt.
    const { stdout } = await readRateLimit(2);
    const data = JSON.parse(stdout);
    const resources = data?.resources || {};
    return GITHUB_RATE_LIMIT_USAGE_RESOURCES.map(resource => normalizeRateLimitUsageEntry(resource, resources[resource])).filter(Boolean);
  } catch {
    return [];
  }
};

/**
 * Enable optional debug logging of actual GitHub API quota usage after each
 * centralized `gh` wrapper attempt. Disabled by default for backward
 * compatibility and to avoid extra `gh api rate_limit` probes in normal runs.
 *
 * @param {object} [options]
 * @param {boolean} [options.enabled=false]
 * @param {(msg: string, options?: object) => Promise<void>|void} [options.log]
 * @param {() => Promise<Array<object>>} [options.fetchUsage] - injectable for tests.
 */
export const configureGitHubRateLimitLogging = ({ enabled = false, log = null, fetchUsage = null } = {}) => {
  githubRateLimitLogging.enabled = enabled === true;
  githubRateLimitLogging.log = typeof log === 'function' ? log : null;
  githubRateLimitLogging.fetchUsage = typeof fetchUsage === 'function' ? fetchUsage : fetchGitHubRateLimitUsage;
  githubRateLimitLogging.lastUsageByResource = null;
};

export const isGitHubRateLimitLoggingEnabled = () => githubRateLimitLogging.enabled;

const formatUsageReset = entry => {
  if (!(entry.resetDate instanceof Date) || Number.isNaN(entry.resetDate.getTime())) return '';
  return `, resets ${entry.resetDate.toISOString()}`;
};

const formatRateLimitUsageEntry = entry => {
  const previous = githubRateLimitLogging.lastUsageByResource?.[entry.resource];
  let deltaText = '';
  if (previous && Number.isFinite(previous.used)) {
    const delta = entry.used - previous.used;
    if (delta > 0) {
      deltaText = ` (+${delta} since last check)`;
    } else if (delta === 0) {
      deltaText = ' (no change)';
    } else {
      deltaText = ' (usage reset since last check)';
    }
  }
  return `${entry.resource}: ${entry.used}/${entry.limit} used${deltaText}, ${entry.remaining} remaining${formatUsageReset(entry)}`;
};

const safelyLogRateLimitUsage = async (logger, message, options) => {
  try {
    await Promise.resolve(logger(message, options));
  } catch {
    // Debug logging must never replace the original gh result or error.
  }
};

export const logGitHubRateLimitUsage = async ({ label = 'gh' } = {}) => {
  if (!githubRateLimitLogging.enabled) return [];
  const logger = githubRateLimitLogging.log || (msg => console.warn(msg));

  try {
    const rawUsage = await githubRateLimitLogging.fetchUsage();
    const usage = (Array.isArray(rawUsage) ? rawUsage : []).map(entry => normalizeRateLimitUsageEntry(entry.resource || entry.name, entry)).filter(Boolean);
    if (usage.length === 0) return [];

    const details = usage.map(formatRateLimitUsageEntry).join('; ');
    await safelyLogRateLimitUsage(logger, `📊 GitHub rate limits after ${label}: ${details}`);
    githubRateLimitLogging.lastUsageByResource = Object.fromEntries(usage.map(entry => [entry.resource, entry]));
    return usage;
  } catch (error) {
    if (global.verboseMode) {
      await safelyLogRateLimitUsage(logger, `⚠️ GitHub rate-limit logging failed after ${label}: ${error.message}`, { verbose: true });
    }
    return [];
  }
};

/**
 * Compute the absolute wait deadline that satisfies issue #1726:
 *   reset + bufferMs (default 10 min) + random(0..jitterMs) (default 0-5 min)
 *
 * @param {Date|null} reset
 * @returns {{ waitMs: number, deadline: Date, reset: Date|null, bufferMs: number, jitterMs: number }}
 */
export const computeRateLimitWait = (reset, now = Date.now()) => {
  const bufferMs = limitReset.bufferMs;
  const jitterMs = Math.floor(Math.random() * (limitReset.jitterMs + 1));
  const resetTime = reset instanceof Date ? reset.getTime() : null;
  const baselineWait = resetTime && resetTime > now ? resetTime - now : 0;
  const waitMs = baselineWait + bufferMs + jitterMs;
  return {
    waitMs,
    deadline: new Date(now + waitMs),
    reset: reset || null,
    bufferMs,
    jitterMs,
  };
};

/**
 * Sleep with optional periodic countdown notifications.
 *
 * @param {number} ms
 * @param {(msg: string) => Promise<void>|void} [log]
 */
const sleepWithCountdown = async (ms, log, signal) => {
  if (ms <= 0) return;
  if (!log || ms <= 60_000) {
    await interruptibleDelay(ms, { signal });
    return;
  }
  let remaining = ms;
  const timer = setInterval(() => {
    remaining -= 60_000;
    if (remaining > 0) {
      const minutes = Math.round(remaining / 60_000);
      Promise.resolve(log(`⏳ Rate-limit wait: ${minutes} min remaining...`)).catch(() => {});
    }
  }, 60_000);
  try {
    await interruptibleDelay(ms, { signal });
  } finally {
    clearInterval(timer);
  }
};

/**
 * Transient-fault classification now lives in `src/lib/runtime/errors/transient-errors.mjs`
 * (issue #2168). Both this module and `src/lib.mjs` import from that leaf
 * module so a pattern added once applies everywhere; previously each file kept
 * its own copy of the list and `GraphQL: Something went wrong while executing
 * your query` was missing from both.
 *
 * Issue #1756: `gh pr create` failed with `HTTP 504: 504 Gateway Timeout
 * (https://api.github.com/graphql)`. `execGhWithRetry`/`ghWithRateLimitRetry`
 * only handled rate-limit errors before — a single 504 was fatal.
 * Issue #2168: the same call failed with GitHub's GraphQL internal error,
 * which is not an HTTP status at all and so was not covered by #1756.
 */

/**
 * Patterns that identify a *transient* failure of GitHub's compare/diff
 * rendering endpoint (`/repos/{owner}/{repo}/compare/{base}...{head}`).
 *
 * Issue #1829: under heavy server load GitHub returns
 *   `HTTP 500: {"message":"...","errors":[{"code":"not_available",...}]}`
 * with the body "this diff is temporarily unavailable due to heavy server
 * load". This is NOT a "commits not indexed yet" condition — the branch and
 * commits are already pushed and `gh pr create` (which does not render the
 * full diff) would succeed. The readiness gate in `lib/github/pulls/auto-pr.mjs`
 * used to treat this as fatal and abort the whole session. These patterns let
 * callers recognise the transient case and degrade gracefully instead.
 *
 * Issue #2168: these markers are now the shared
 * `GITHUB_SERVER_TRANSIENT_PATTERNS` list. HTTP 500 used to be matched only
 * here, on the theory that a bare 500 is too broad to retry blindly. That
 * carve-out is what let GitHub's GraphQL internal error abort `gh pr create`,
 * so 5xx/GraphQL-internal responses are now retryable everywhere; writes that
 * could double-apply are made idempotent at the call site instead (see
 * `src/lib/github/pulls/pr-idempotency.mjs`).
 */
const TRANSIENT_COMPARE_API_PATTERNS = GITHUB_SERVER_TRANSIENT_PATTERNS;

/**
 * Detect whether `error` represents a transient failure of GitHub's
 * compare/diff endpoint (issue #1829). Returns true for the documented
 * "heavy server load" / `not_available` HTTP 500 response as well as the
 * standard transient gateway codes (502/503/504), so the auto-PR readiness
 * gate can fall through to PR creation rather than aborting.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
const isTransientCompareApiError = error => {
  const text = collectErrorText(error).toLowerCase();
  if (!text) return false;
  return TRANSIENT_COMPARE_API_PATTERNS.some(pattern => text.includes(pattern));
};

/**
 * Wrap `fn` so that GitHub rate-limit errors are converted into a sleep until
 * (resetTime + bufferMs + jitterMs) followed by a retry. Transient network
 * errors (504/502/503, socket hang up, TLS timeouts) get exponential backoff
 * and a separate retry budget. Other errors are rethrown immediately so we
 * don't mask programming bugs or 404s.
 *
 * Issue #1726 — rate-limit retry. Issue #1756 — transient network retry.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @param {object} [options]
 * @param {number} [options.maxAttempts] - hard cap on rate-limit retries (default `retryLimits.maxApiRetries`).
 * @param {() => Promise<void>} [options.beforeRateLimitRetry] - reset partial clone state before a rate-limit wait.
 * @param {number} [options.transientMaxAttempts] - hard cap on transient network retries (default `retryLimits.maxApiRetries`).
 * @param {number} [options.transientDelay] - initial transient retry delay in ms (default 1000).
 * @param {number} [options.transientBackoff] - backoff multiplier for transient retries (default 2).
 * @param {string} [options.label] - prefix for log messages.
 * @param {(msg: string) => Promise<void>|void} [options.log] - logger. Defaults to console.warn.
 * @param {boolean} [options.retryTruncatedReply] - `fn` only reads, so GitHub's
 *   empty/truncated error reply ("unexpected end of JSON input") is retried too
 *   (issue #4149). Never set it for a write: see issue #2571.
 * @returns {Promise<T>}
 */
export const ghWithRateLimitRetry = async (fn, options = {}) => {
  const maxAttempts = options.maxAttempts ?? retryLimits.maxApiRetries;
  // Issue #2168: the transient budget used to reuse `maxApiRetries` (3 attempts
  // at 1s + 2s). GitHub's GraphQL internal errors routinely outlast that.
  const transientMaxAttempts = options.transientMaxAttempts ?? retryLimits.maxGitHubTransientRetries;
  const transientDelay = options.transientDelay ?? retryLimits.initialGitHubTransientDelayMs;
  const transientBackoff = options.transientBackoff ?? 2;
  const label = options.label || 'gh';
  const log = options.log || (msg => console.warn(msg));

  // Issue #3552 follow-up: the loop itself is the shared
  // `retryGitHubOperation`, which also retries a *resolved* failed command
  // result. command-stream's `$` resolves `{ code, stderr }` on a non-zero exit
  // instead of rejecting, so before this every `$\`gh ...\`` routed through
  // `wrapDollarWithGhRetry` was single-shot - rate limits and 5xx included.
  // Two independent budgets remain: a long string of rate-limit responses
  // shouldn't burn the transient-error retries, and vice versa.
  const attemptOperation = async (...args) => {
    await checkTaskStop(options.signal);
    return fn(...args);
  };
  return retryGitHubOperation(attemptOperation, {
    label,
    retryTruncatedReply: options.retryTruncatedReply,
    maxAttempts: transientMaxAttempts,
    networkMaxAttempts: options.transientMaxAttempts ?? networkAttemptLimit('maxGitHubTransientRetries'),
    networkRetryBudgetMs: options.networkRetryBudgetMs,
    signal: options.signal,
    delayMs: transientDelay,
    backoff: transientBackoff,
    sleep: ms => sleepWithCountdown(ms, log, options.signal),
    afterAttempt: async ({ failed, error, outcome, attempt }) => {
      if (failed && global.verboseMode) {
        const detail = (error || outcome)?.stderr?.toString().trim();
        if (detail && hasNetworkEof(detail)) await log(`[VERBOSE] ${label} attempt=${attempt} ${sanitizeCredentialText(detail)}`);
      }
      await logGitHubRateLimitUsage({ label });
    },
    rateLimit: {
      maxAttempts,
      isRateLimited: isRateLimitError,
      wait: async (failure, attempt) => {
        await options.beforeRateLimitRetry?.();
        const reset = parseRateLimitReset(failure) || (await fetchNextRateLimitReset());
        const { waitMs, deadline, bufferMs, jitterMs } = computeRateLimitWait(reset);
        const waitMinutes = Math.round(waitMs / 60_000);
        const resetSummary = reset ? `reset at ${reset.toISOString()}` : 'reset time unknown (using buffer + jitter only)';
        await Promise.resolve(log(`⏳ ${label}: GitHub API rate limit hit (attempt ${attempt}/${maxAttempts}). Waiting ${waitMinutes} min (${resetSummary}; buffer ${Math.round(bufferMs / 60_000)} min + jitter ${Math.round(jitterMs / 1000)}s) until ${deadline.toISOString()}.`));
        await options.onRateLimitWait?.(waitMs);
        await sleepWithCountdown(waitMs, log, options.signal);
        await options.afterRateLimitWait?.();
      },
    },
    log: (message, { kind, threw, diagnostics } = {}) => {
      // A caller which disabled inner retries (e.g. clone) owns the terminal verdict.
      if (kind === 'transient-exhausted' && options.transientMaxAttempts === 1) return;
      if (kind !== 'not-retrying') return log(message);
      // A thrown non-retryable error is about to abort the caller, so say why.
      // A resolved non-zero exit is routinely an expected answer (a 404 probe),
      // so it is not announced on every call.
      if (threw) return log(`ℹ️ ${label}: error is not retryable [${diagnostics}]; propagating to caller.`);
    },
  });
};

/**
 * True when the `gh` command line only reads from GitHub, so a reply GitHub
 * lost ("unexpected end of JSON input") may be asked for again (issue #4149).
 * Pass the result as `ghWithRateLimitRetry`'s `retryTruncatedReply`.
 *
 * @param {string} command
 * @returns {boolean}
 */
export const isReadOnlyGhCommand = command => classifyGitHubCommand(command)?.readOnly === true;

/**
 * Convenience wrapper around child_process.exec that retries on rate-limit
 * errors. Use it for callers that build a `gh` command string and want the
 * existing exec-based ergonomics.
 *
 * @param {string} command
 * @param {object} [options] - forwarded to ghWithRateLimitRetry, plus `execOptions`.
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
export const execGhWithRetry = async (command, options = {}) => {
  const { execOptions, ...retryOptions } = options;
  return ghWithRateLimitRetry(() => runShell(exec, command, execOptions), {
    label: retryOptions.label || `gh exec (${command.split(/\s+/).slice(0, 3).join(' ')})`,
    retryTruncatedReply: isReadOnlyGhCommand(command),
    signal: execOptions?.signal,
    ...retryOptions,
  });
};

/**
 * Wrap a command-stream `$` tagged-template so every `$gh ...` it issues is
 * retried on rate-limit errors. Returns a callable that delegates to the
 * underlying `$` for non-`gh` commands and through `ghWithRateLimitRetry` for
 * `gh ...` commands.
 *
 * Usage at the top of a file:
 *   const { $: rawDollar } = await use('command-stream');
 *   const $ = wrapDollarWithGhRetry(rawDollar);
 *
 * The wrapper also forwards command-stream's options-call form, so the
 * "do not mirror this probe" idiom (see src/lib/runtime/quiet-probe.mjs) keeps working
 * on a wrapped `$` - issue #2130, where read-only probes dumped raw API
 * payloads into the log that gets attached to the pull request:
 *
 *   await $(QUIET_PROBE)`gh api repos/${owner}/${repo}`;
 *
 * @template T
 * @param {(strings: TemplateStringsArray, ...values: unknown[]) => Promise<T>} dollar
 * @param {object} [options] - forwarded to ghWithRateLimitRetry per call.
 * @returns {(strings: TemplateStringsArray, ...values: unknown[]) => Promise<T>}
 */
export const wrapDollarWithGhRetry = (dollar, options = {}) => {
  if (typeof dollar !== 'function') {
    throw new TypeError(`Expected command-stream's $ export to be a function, received ${typeof dollar}. Enable HIVE_MIND_USE_M_DEBUG=1 for loader diagnostics.`);
  }
  // Already wrapped (e.g. a `$` handed in by a caller): never nest two loops.
  if (isGitHubRetryWrapped(dollar)) return dollar;
  const wrapped = (strings, ...values) => {
    // Options-call form: `$({ mirror: false })` returns a new tag bound to
    // those options. Template literals always arrive as an array of quasis, so
    // a plain object here is unambiguous.
    if (strings && !Array.isArray(strings) && typeof strings === 'object') {
      // A stub `$` (tests) may return something else; it is passed through as before.
      const bound = dollar(strings.signal && strings.stdin === undefined && !strings.interactive ? { ...strings, stdin: 'ignore', interactive: false } : strings);
      return typeof bound === 'function' ? wrapDollarWithGhRetry(bound, { ...options, signal: strings.signal ?? options.signal }) : bound;
    }
    // Reconstruct the literal command for inspection (sufficient — leading
    // `gh ` is what we care about).
    let preview = '';
    for (let i = 0; i < strings.length; i++) {
      preview += strings[i];
      if (i < values.length) preview += String(values[i] ?? '');
    }
    // Issue #2168: "retry for any git/github operation". Network-facing git
    // commands (`git push`/`fetch`/`pull`/`ls-remote`) get the same treatment
    // here so every module already using the wrapped `$` is covered without
    // touching its call sites. Everything else passes straight through.
    const operation = classifyGitHubCommand(preview);
    if (!operation) return dollar(strings, ...values);
    if (operation.tool === 'git') {
      return (async () => {
        const { gitCmdRetry } = await import('../../lib.mjs');
        return gitCmdRetry(() => dollar(strings, ...values), { label: `$git (${operation.subcommand})`, write: operation.subcommand === 'push', ...options });
      })();
    }
    const run = () => runTemplate(dollar, strings, ...values);
    return ghWithRateLimitRetry(operation.readOnly && options.signal ? () => boundedProbe('GitHub read', run, options.signal) : run, {
      label: `$gh (${preview.trim().split(/\s+/).slice(0, 3).join(' ')})`,
      retryTruncatedReply: operation.readOnly,
      ...options,
    });
  };
  // Preserve a reference to the underlying $ for consumers that need it.
  wrapped.raw = dollar;
  wrapped[GITHUB_RETRY_WRAPPED] = true;
  return wrapped;
};

/**
 * Wrap a `(command, args, options) => result` runner - the `spawn`/`execFile`
 * shape used by modules that pass argv arrays instead of a shell string - so
 * the GitHub operations it starts are retried exactly like `wrapDollarWithGhRetry`
 * retries `$` calls: `gh ...` through `ghWithRateLimitRetry` (rate limit + 5xx),
 * network git through `gitCmdRetry` (5xx, dropped packs, anonymous-limit auth
 * repair). Local commands pass straight through.
 *
 * The runner may reject (`execFile`) or resolve `{ code, stdout, stderr }`;
 * either way the caller sees the last attempt in the shape it already handles.
 *
 * @template R
 * @param {(command: string, args: string[], options?: object) => Promise<R>} run
 * @param {object} [options] - forwarded to the retry wrapper per call.
 * @returns {(command: string, args: string[], options?: object) => Promise<R>}
 */
export const wrapRunnerWithGitHubRetry = (run, options = {}) =>
  wrapRunnerWithTransientRetry(run, {
    ...options,
    retryGh: (fn, retryOptions) => ghWithRateLimitRetry(fn, retryOptions),
    retryGit: async (fn, retryOptions) => {
      const { gitCmdRetry } = await import('../../lib.mjs');
      return gitCmdRetry(fn, retryOptions);
    },
  });

export { isTransientNetworkError, isTransientCompareApiError };

export default {
  isRateLimitError,
  isTransientNetworkError,
  isTransientCompareApiError,
  parseRateLimitReset,
  fetchNextRateLimitReset,
  fetchGitHubRateLimitUsage,
  configureGitHubRateLimitLogging,
  isGitHubRateLimitLoggingEnabled,
  logGitHubRateLimitUsage,
  computeRateLimitWait,
  ghWithRateLimitRetry,
  isReadOnlyGhCommand,
  execGhWithRetry,
  wrapDollarWithGhRetry,
  wrapRunnerWithGitHubRetry,
};

// /limits shares a GitHub-only cache across all bot requests. A caller's
// repository target must never redirect the probe for the entire process.
let rateQuery;
export const queryRateLimit = () => {
  if (!rateQuery) {
    const timeout = 60_000;
    const signal = AbortSignal.timeout(timeout);
    const read = () => execGhWithRetry('gh api rate_limit', { label: 'gh api rate_limit', maxAttempts: 1, execOptions: { timeout, signal } });
    rateQuery = withTarget({ provider: 'github' }, () => boundedProbe('GitHub quota', read, signal)).finally(() => {
      rateQuery = null;
    });
  }
  return rateQuery;
};
