#!/usr/bin/env node

/**
 * The one retry loop behind every GitHub operation (`gh ...` and network git).
 *
 * Issue #3552 follow-up: "all GitHub operations must be retry-able, handled by
 * deduplicated universal code". Before this module the codebase had five
 * hand-written retry loops (`ghWithRateLimitRetry`, `ghRetry`, `ghCmdRetry`,
 * `gitCmdRetry`, plus two in the release scripts), and they disagreed about
 * what a failure *is*:
 *
 *   - `ghWithRateLimitRetry` only retried when `fn` *rejected*. command-stream's
 *     `$` never rejects on a non-zero exit - it resolves `{ code, stdout,
 *     stderr }` - so every `$\`gh ...\`` issued through `wrapDollarWithGhRetry`
 *     ran exactly once, even on `HTTP 502` or `API rate limit exceeded`.
 *     (experiments/wrapped-dollar-gh-retry-real.mjs reproduces it.)
 *   - `ghCmdRetry` / `gitCmdRetry` only handled resolved results, so a runner
 *     that throws (`execFile`, `promisify(exec)`) was never retried by them.
 *
 * `retryGitHubOperation` accepts both shapes: a rejection, or a resolved
 * command result with a non-zero `code`. Whatever the last attempt produced is
 * handed back in the same shape, so wrapping a call never changes how the
 * caller sees success or failure - only how many times it was tried.
 *
 * This file is a dependency-free leaf (Node built-ins and other leaf modules
 * only), because the release scripts import it in CI jobs that never run
 * `npm install` (helm-release).
 */

import { interruptibleDelay } from '../runtime/interruptible-sleep.mjs';
import { routeRunner } from '../git-hosting/routing.mjs';
import { networkFailure } from '../network/policy.mjs';
import { createNetworkRetryWindow } from '../network/retry-window.mjs';
import { setTimeout as sleepUntil } from 'node:timers/promises';
import { execSync } from 'node:child_process';

import { describeTransientError, hasNetworkEof, formatTransientDiagnostics } from '../runtime/errors/transient-errors.mjs';

/**
 * Git subcommands that talk to the remote and are safe to re-run verbatim
 * (issue #2168). `git clone` is excluded on purpose: a partially written
 * destination makes a retry fail with a misleading "already exists" error
 * (see src/lib/git/retry.mjs).
 */
const GIT_NETWORK_SUBCOMMANDS = Object.freeze(['push', 'fetch', 'pull', 'ls-remote']);

/**
 * Read the git subcommand for both runtime retry policy and clone linting.
 *
 * Handles the `git -C <dir> push ...` and `git --no-pager fetch ...` forms by
 * skipping leading option tokens (and their argument, for the options that take
 * one) before looking at the subcommand.
 *
 * @param {string} command - the reconstructed shell command line.
 * @returns {string|null} the first git subcommand, or null when absent.
 */
export const gitSubcommand = command => {
  const text = String(command ?? '').trim();
  if (!/^git(?:\s|$)/.test(text)) return null;
  const tokens = text.split(/\s+/).slice(1);
  const optionsWithValue = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith('-')) return token;
    if (optionsWithValue.has(token)) i++;
  }
  return null;
};

// Only commands safe to retry verbatim. Clones need their own cleanup loop.
export const matchGitNetworkCommand = command => {
  const subcommand = gitSubcommand(command);
  return GIT_NETWORK_SUBCOMMANDS.includes(subcommand) ? subcommand : null;
};

/**
 * Marks an executor that already retries GitHub operations, so wrapping it a
 * second time returns it unchanged instead of nesting two retry loops (which
 * would multiply the attempts). Wrapping at the point of use is therefore
 * always safe, even when the caller may already have wrapped the executor.
 */
export const GITHUB_RETRY_WRAPPED = Symbol.for('hive-mind.github-retry-wrapped');

/** True when `fn` was returned by one of the GitHub retry wrap factories. */
export const isGitHubRetryWrapped = fn => typeof fn === 'function' && fn[GITHUB_RETRY_WRAPPED] === true;

/** Defaults used when the caller passes nothing (scripts have no lib/config/config.mjs). */
export const DEFAULT_GITHUB_RETRY = Object.freeze({ maxAttempts: 5, delayMs: 2000, backoff: 2 });

/**
 * `gh` subcommands that never reach the network (or are interactive), so a
 * retry could not change their outcome. Everything else `gh` does is an API
 * call and must be retried.
 */
const LOCAL_GH_COMMANDS = Object.freeze(['--version', '-v', 'version', '--help', '-h', 'help', 'completion', 'config', 'alias', 'environment', 'auth token', 'auth setup-git', 'auth switch', 'auth logout', 'auth login', 'auth refresh']);

const commandBaseName = command =>
  String(command ?? '')
    .split(/[\\/]/)
    .pop();

const isLocalGhCommand = tokens => {
  const two = tokens.slice(0, 2).join(' ');
  return tokens.length === 0 || LOCAL_GH_COMMANDS.includes(tokens[0]) || LOCAL_GH_COMMANDS.includes(two);
};

/**
 * `gh <noun> <verb>` verbs that only read from GitHub, so re-running them after
 * a lost reply cannot apply anything twice (issue #4149).
 */
const READ_ONLY_GH_VERBS = Object.freeze(['view', 'list', 'status', 'checks', 'diff']);

/** `gh api` flags that add request fields; without `--method` they make gh send a POST. */
const GH_API_FIELD_FLAG = /^(?:-[fF]|--field|--raw-field|--input)(?:=|$)|^-[fF]./;

/**
 * The HTTP method `gh api` will use for these argv tokens (after `api`).
 * Mirrors gh's own rule: an explicit `-X`/`--method` wins, otherwise any field
 * or `--input` makes it a POST, otherwise it is a GET.
 *
 * @param {string[]} tokens - argv after `gh api`.
 * @returns {string} upper-case method.
 */
export const ghApiMethod = tokens => {
  let method = null;
  let hasFields = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const inline = token.match(/^(?:--method=|-X)(.+)$/);
    if (inline) method = inline[1];
    else if (token === '-X' || token === '--method') method = tokens[++i] ?? method;
    else if (GH_API_FIELD_FLAG.test(token)) hasFields = true;
  }
  if (method)
    return String(method)
      .replace(/^['"]|['"]$/g, '')
      .toUpperCase();
  return hasFields ? 'POST' : 'GET';
};

/**
 * True when a `gh` invocation (argv after `gh`) can only read: `gh api` with
 * GET/HEAD, a GraphQL query that is not a mutation, `gh search ...`, or a
 * `gh <noun> view|list|status|checks|diff`. Unknown shapes are treated as
 * writes, so the answer errs toward not repeating a request.
 *
 * @param {string[]} rest
 * @returns {boolean}
 */
const isReadOnlyGhCommand = rest => {
  const [first, second] = rest;
  if (first === 'api') {
    const tokens = rest.slice(1);
    if (tokens.includes('graphql')) {
      // A GraphQL query is POSTed but reads; a mutation, or a body we cannot
      // see (`--input`, `query=@file`), may write.
      return !tokens.some(token => /\bmutation\b/i.test(token) || /^--input(?:=|$)/.test(token) || /^['"]?query=@/.test(token));
    }
    return ['GET', 'HEAD'].includes(ghApiMethod(tokens));
  }
  if (first === 'search') return true;
  return READ_ONLY_GH_VERBS.includes(second);
};

/**
 * Decide whether a command is a GitHub operation that must be retried.
 *
 * Accepts either a whole command line (`'gh api user'`, `'git -C dir push'`) or
 * the `spawn`/`execFile` form (`'gh', ['api', 'user']`).
 *
 * `readOnly` (issue #4149) says whether the operation cannot change anything
 * on GitHub, so a reply lost after GitHub served it is safe to ask for again.
 *
 * @param {string} command - a command line, or the executable when `args` is given.
 * @param {string[]} [args] - argv after the executable.
 * @returns {{ tool: 'gh'|'git', subcommand: string, label: string, readOnly: boolean }|null}
 */
export const classifyGitHubCommand = (command, args) => {
  const tokens = Array.isArray(args)
    ? [commandBaseName(command), ...args.map(String)]
    : String(command ?? '')
        .trim()
        .split(/\s+/);
  const [tool, ...rest] = tokens;
  if (tool === 'gh') {
    if (isLocalGhCommand(rest)) return null;
    const subcommand = rest.slice(0, 2).join(' ');
    return { tool: 'gh', subcommand, label: `gh ${subcommand}`, readOnly: isReadOnlyGhCommand(rest) };
  }
  if (tool === 'git') {
    const subcommand = matchGitNetworkCommand(tokens.join(' '));
    return subcommand ? { tool: 'git', subcommand, label: `git ${subcommand}`, readOnly: subcommand === 'fetch' || subcommand === 'ls-remote' } : null;
  }
  return null;
};

/**
 * True for a *resolved* command result that reports failure: command-stream's
 * `{ code, stdout, stderr }`, or the same shape from a `spawn`-based runner.
 * The stdout/stderr requirement keeps API payloads that merely contain a
 * `code` field from being mistaken for a failed process.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export const isFailedCommandResult = value => Boolean(value) && typeof value === 'object' && typeof value.code === 'number' && value.code !== 0 && ('stdout' in value || 'stderr' in value);

const defaultSleep = interruptibleDelay;

const defaultLog = (message, { level } = {}) => {
  if (level === 'verbose') return;
  console.warn(message);
};

/**
 * Run `fn` and retry it while its failure is a transient GitHub/network fault.
 *
 * @template T
 * @param {() => Promise<T>} fn - the operation; may reject or resolve a failed command result.
 * @param {object} [options]
 * @param {string} [options.label] - prefix for log lines.
 * @param {string} [options.noun] - word used in the log line ("network", "git", or '' for none).
 * @param {number} [options.maxAttempts] - total attempts allowed for transient faults.
 * @param {number} [options.delayMs] - first back-off delay.
 * @param {number} [options.backoff] - back-off multiplier.
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {(message: string, meta: {level: 'warn'|'error'|'verbose', kind: string, threw: boolean}) => unknown} [options.log]
 * @param {{ isRateLimited: (failure: unknown) => boolean, maxAttempts: number, wait: (failure: unknown, attempt: number) => Promise<void> }} [options.rateLimit]
 *   - optional rate-limit policy with its own budget (see lib/github/rate-limit.mjs).
 * @param {(value: unknown) => boolean} [options.isFailedResult] - which resolved values count as a
 *   failure (default `isFailedCommandResult`).
 * @param {boolean} [options.sharedBudget] - count rate-limit waits against `maxAttempts`
 *   instead of a separate `rateLimit.maxAttempts` budget (the historical `ghRetry` contract).
 * @param {(info: {description: object, attempt: number, failure: unknown}) => Promise<void>} [options.beforeRetry]
 *   - hook run before a transient retry (git uses it to repair auth, issue #2192).
 * @param {(info: {outcome: unknown, error: unknown, threw: boolean, failed: boolean, attempt: number}) => Promise<void>} [options.afterAttempt]
 *   - hook run after every attempt (usage logging, stderr mirroring).
 * @param {boolean} [options.retryTruncatedReply] - also retry `unexpected end of JSON input`
 *   (GitHub's error reply lost its body). Pass it only for read-only operations,
 *   e.g. `classifyGitHubCommand(...).readOnly` (issue #4149).
 * @returns {Promise<T>}
 */
export const retryGitHubOperation = async (fn, options = {}) => {
  const policy = createRetryPolicy(options);
  const { sleep = defaultSleep, log = defaultLog, rateLimit = null, beforeRetry = null, afterAttempt = null } = options;
  for (;;) {
    const attempt = policy.startAttempt();
    let outcome;
    let error;
    let threw = false;
    try {
      outcome = await fn();
    } catch (caught) {
      threw = true;
      error = caught;
    }
    if (afterAttempt) await afterAttempt({ outcome, error, threw, failed: threw || policy.isFailedResult(outcome), attempt });
    const step = policy.decide({ outcome, error, threw, rateLimit });
    if (step.message) await log(step.message, step.meta);
    if (step.action === 'return') return outcome;
    if (step.action === 'settle') {
      if (threw) throw error;
      return outcome;
    }
    if (step.action === 'rate-limit-wait') {
      await rateLimit.wait(step.failure, step.used, step.limit);
      continue;
    }
    if (beforeRetry) await beforeRetry({ description: step.description, attempt: step.position, failure: step.failure });
    // The warning is logged after the hook, as it always was.
    await log(step.retryMessage, step.retryMeta);
    if (options.signal) await sleepUntil(step.waitMs, undefined, { signal: options.signal });
    else await sleep(step.waitMs);
    if (step.transport && policy.expired()) {
      if (threw) throw error;
      return outcome;
    }
  }
};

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
      return execSync(command, { ...execOptions, stdio }); // hive-sync-ok: execSyncWithRetry is for release scripts, never the bot
    } catch (error) {
      if (execOptions.stdio === 'inherit' && error?.stderr?.length) process.stderr.write(error.stderr);
      throw error;
    }
  };
  const operation = classifyGitHubCommand(command);
  if (!operation) return run();
  // hive-sync-ok: execSyncWithRetry is for release scripts, never the bot
  return retryGitHubOperationSync(run, { label: operation.label, noun: operation.tool === 'git' ? 'git' : 'network', retryTruncatedReply: operation.readOnly, ...retryOptions });
};

/**
 * The retry policy both drivers share: counts attempts and decides, after
 * each one, whether to return, hand the failure back, wait out a rate limit,
 * or back off and retry. Kept free of I/O so the async and sync loops above
 * cannot drift apart.
 */
const createRetryPolicy = options => {
  const { label = 'GitHub operation', noun = 'network', maxAttempts = DEFAULT_GITHUB_RETRY.maxAttempts, delayMs = DEFAULT_GITHUB_RETRY.delayMs, backoff = DEFAULT_GITHUB_RETRY.backoff, isFailedResult = isFailedCommandResult, sharedBudget = false, retryTruncatedReply = false } = options;
  const window = createNetworkRetryWindow(options);
  const networkLimit = options.networkMaxAttempts ?? options.maxAttempts ?? Infinity;
  const faultName = noun ? `transient ${noun} error` : 'transient error';
  let attempt = 0;
  let transientAttempts = 0;
  let rateLimitAttempts = 0;
  const budgetLeft = used => (sharedBudget ? attempt < maxAttempts : used < maxAttempts);

  const decide = ({ outcome, error, threw, rateLimit }) => {
    if (!(threw || isFailedResult(outcome))) return { action: 'return' };
    const failure = threw ? error : outcome;

    if (rateLimit?.isRateLimited(failure)) {
      rateLimitAttempts++;
      const limit = sharedBudget ? maxAttempts : rateLimit.maxAttempts;
      const used = sharedBudget ? attempt : rateLimitAttempts;
      if (used < limit) return { action: 'rate-limit-wait', failure, used, limit };
      if (!sharedBudget) {
        return { action: 'settle', message: `❌ ${label}: rate limit still active after ${rateLimitAttempts} attempts; giving up.`, meta: { level: 'error', kind: 'rate-limit-exhausted', threw } };
      }
    }

    // Classify once and log the verdict on every path, including "not
    // retrying", so the next unknown failure is diagnosable from the log.
    const description = describeTransientError(failure, { truncatedReplyIsTransient: retryTruncatedReply });
    const diagnostics = formatTransientDiagnostics(description);
    // A write may have succeeded before the reply was lost. As for truncated
    // JSON, only a known read is safe to replay. Git has its own transport policy.
    const fault = networkFailure(failure, { write: !retryTruncatedReply, cli: true });
    const rejectedRef = noun === 'git' && /\[remote rejected\].*fatal error in commit_refs/i.test(description.text);
    const write = options.write ?? (options.retryTruncatedReply === false || /\b(?:push|create|merge|comment|edit|delete|publish|upload)\b/i.test(label));
    if (fault.code === 'certificate') return { action: 'settle', message: 'Certificate validation failed. Check the server trust chain.', meta: { level: 'error', kind: 'certificate', threw } };
    if (!retryTruncatedReply && ((noun !== 'git' && hasNetworkEof(description.text)) || (write && !rejectedRef && fault.transient && !fault.retry))) {
      return { action: 'settle', message: `⚠️ ${label}: uncertain response, not repeating a possible write [${diagnostics}]`, meta: { level: 'warning', kind: 'uncertain-write', threw, diagnostics } };
    }
    const position = sharedBudget ? attempt : transientAttempts + 1;
    if (description.transient) transientAttempts++;
    const transport = ['network', 'git-transport', 'github-truncated-reply'].includes(description.category);
    const retryIndex = sharedBudget ? attempt : transientAttempts;
    const waitMs = transport ? window.next(retryIndex, delayMs, backoff) : delayMs * Math.pow(backoff, retryIndex - 1);
    const exhausted = transport ? retryIndex >= networkLimit || waitMs === null : !budgetLeft(transientAttempts);
    if (!description.transient || exhausted || failure?.name === 'AbortError' || options.signal?.aborted) {
      if (description.transient && !sharedBudget) {
        return { action: 'settle', message: `❌ ${label}: ${faultName} persisted after ${transientAttempts} attempts; giving up. [${diagnostics}]`, meta: { level: 'error', kind: 'transient-exhausted', threw, diagnostics } };
      }
      const exit = threw ? '' : ` exit=${outcome?.code}`;
      return { action: 'settle', message: `   ${label}: not retrying [${diagnostics}] attempt=${position}/${maxAttempts}${exit}`, meta: { level: 'verbose', kind: 'not-retrying', threw, diagnostics } };
    }
    const progress = transport && networkLimit === Infinity ? `attempt ${position}, network budget ${Math.ceil(window.remaining() / 1000)}s left` : `attempt ${position}/${maxAttempts}`;
    return {
      action: 'retry',
      failure,
      description,
      position,
      waitMs,
      transport,
      retryMessage: `⚠️ ${label}: ${faultName} (${progress}), retrying in ${Math.round(waitMs / 1000)}s... [${diagnostics}]`,
      retryMeta: { level: 'warn', kind: 'retrying', threw, diagnostics, waitMs },
    };
  };

  return { startAttempt: () => ++attempt, isFailedResult, decide, expired: window.expired };
};

/**
 * Wrap a `(command, args, options) => result` runner so the GitHub operations
 * it starts are retried, and everything else passes straight through.
 *
 * `retryGh` / `retryGit` let a caller plug in a richer policy (the rate-limit
 * aware `ghWithRateLimitRetry` in src/); the defaults use the plain transient
 * loop above, which is what the dependency-free release scripts need.
 *
 * @template R
 * @param {(command: string, args: string[], options?: object) => Promise<R>} run
 * @param {object} [options] - forwarded to the retry function.
 * @param {(fn: () => Promise<R>, options: object) => Promise<R>} [options.retryGh]
 * @param {(fn: () => Promise<R>, options: object) => Promise<R>} [options.retryGit]
 * @returns {(command: string, args: string[], options?: object) => Promise<R>}
 */
export const wrapRunnerWithTransientRetry = (run, options = {}) => {
  if (typeof run !== 'function') throw new TypeError(`Expected a command runner function, received ${typeof run}.`);
  if (isGitHubRetryWrapped(run)) return run;
  const { retryGh = retryGitHubOperation, retryGit = retryGitHubOperation, ...retryOptions } = options;
  const routed = routeRunner(run);
  const wrapped = (command, args = [], runOptions) => {
    const operation = classifyGitHubCommand(command, args);
    if (!operation) return run(command, args, runOptions);
    const retry = operation.tool === 'gh' ? retryGh : retryGit;
    return retry(() => routed(command, args, runOptions), { label: operation.label, noun: operation.tool === 'git' ? 'git' : 'network', retryTruncatedReply: operation.readOnly, signal: runOptions?.signal, ...retryOptions });
  };
  wrapped.raw = run;
  wrapped[GITHUB_RETRY_WRAPPED] = true;
  return wrapped;
};

export default { DEFAULT_GITHUB_RETRY, GITHUB_RETRY_WRAPPED, classifyGitHubCommand, ghApiMethod, isGitHubRetryWrapped, isFailedCommandResult, execSyncWithRetry, retryGitHubOperation, retryGitHubOperationSync, wrapRunnerWithTransientRetry };
