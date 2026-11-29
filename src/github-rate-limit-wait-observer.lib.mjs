/**
 * Let a caller see when a GitHub operation it started is waiting for the API
 * rate limit to reset (issue #4193).
 *
 * The retry wrappers (`ghCmdRetry`/`ghRetry` in src/lib.mjs and
 * `ghWithRateLimitRetry` in src/github-rate-limit.lib.mjs) already wait for the
 * reset, but they do it silently, deep inside whatever check is running. The
 * Telegram bot runs several of those checks before it replies to `/solve`, so a
 * spent quota meant up to two waits of `reset + 10 min + jitter` with no visible
 * answer at all. The bot scopes an observer around a command with
 * {@link withGitHubRateLimitWaitObserver}, and the wrappers report each wait
 * through {@link notifyGitHubRateLimitWait}, without either side importing
 * the other.
 *
 * `AsyncLocalStorage` keeps observers per command: two commands handled at the
 * same time each see only their own waits.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage();

/** An observer slower than this does not hold up the GitHub operation it watches. */
export const OBSERVER_TIMEOUT_MS = 15_000;

const debug = {
  enabled: false,
  log: message => console.log(message),
};

/**
 * Turn on tracing of observer notifications (off by default). The bot enables
 * it with `--verbose`, so the next report shows which wait the chat was told about.
 *
 * @param {{ enabled?: boolean, log?: (message: string) => void }} [options]
 */
export const configureGitHubRateLimitWaitObserverDebug = ({ enabled = false, log = null } = {}) => {
  debug.enabled = enabled === true;
  debug.log = typeof log === 'function' ? log : message => console.log(message);
};

/**
 * Run `fn` so that every GitHub rate-limit wait it causes is reported to
 * `observer`. Nested scopes stack: the inner and the outer observer both hear
 * the waits of the inner scope.
 *
 * @template T
 * @param {(event: GitHubRateLimitWaitEvent) => unknown} observer
 * @param {() => T} fn
 * @returns {T}
 */
export const withGitHubRateLimitWaitObserver = (observer, fn) => {
  if (typeof observer !== 'function') return fn();
  const parent = storage.getStore() || [];
  return storage.run([...parent, observer], fn);
};

/**
 * Run `fn` with no observers, even inside an observed scope. A command uses it
 * for the work it hands off after answering (the started session, the queue),
 * so a later wait there does not post a "waiting for GitHub" message under a
 * command that was already answered.
 *
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export const withoutGitHubRateLimitWaitObservers = fn => storage.run([], fn);

/** True when the current async context has at least one observer. */
export const hasGitHubRateLimitWaitObserver = () => (storage.getStore() || []).length > 0;

const withTimeout = (promise, ms) => {
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve('timeout'), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/**
 * @typedef {object} GitHubRateLimitWaitEvent
 * @property {'waiting'|'resumed'} phase - `waiting` before the sleep, `resumed` after it.
 * @property {string} label - the operation that hit the limit, e.g. `check repo owner/repo`.
 * @property {Date|null} reset - when GitHub said the window resets (null when unknown).
 * @property {Date} deadline - when the operation will be tried again.
 * @property {number} waitMs - the length of the wait.
 * @property {number} attempt - the attempt that hit the limit.
 * @property {number} maxAttempts - the attempt budget.
 */

/**
 * Report a rate-limit wait to the observers of the current async context. Never
 * throws and never takes longer than {@link OBSERVER_TIMEOUT_MS}: telling the
 * user about a wait must not change how the GitHub operation behaves.
 *
 * @param {GitHubRateLimitWaitEvent} event
 * @returns {Promise<number>} how many observers were notified.
 */
export const notifyGitHubRateLimitWait = async event => {
  const observers = storage.getStore() || [];
  if (debug.enabled) debug.log(`[VERBOSE] GitHub rate-limit wait ${event?.phase || 'waiting'} for ${event?.label || 'gh'}: ${observers.length} observer(s), deadline ${event?.deadline instanceof Date ? event.deadline.toISOString() : 'unknown'}`);
  if (observers.length === 0) return 0;
  await Promise.all(
    observers.map(async observer => {
      try {
        const outcome = await withTimeout(
          Promise.resolve().then(() => observer(event)),
          OBSERVER_TIMEOUT_MS
        );
        if (outcome === 'timeout' && debug.enabled) debug.log(`[VERBOSE] GitHub rate-limit wait observer timed out after ${OBSERVER_TIMEOUT_MS}ms`);
      } catch (error) {
        if (debug.enabled) debug.log(`[VERBOSE] GitHub rate-limit wait observer failed: ${error?.message || error}`);
      }
    })
  );
  return observers.length;
};

/**
 * Sleep for a rate-limit wait, telling the observers before and after.
 *
 * @param {object} details - `label`, `reset`, `deadline`, `waitMs`, `attempt`, `maxAttempts`.
 * @param {(ms: number) => Promise<unknown>} sleep
 */
export const sleepThroughGitHubRateLimitWait = async (details, sleep) => {
  await notifyGitHubRateLimitWait({ ...details, phase: 'waiting' });
  await sleep(details.waitMs);
  await notifyGitHubRateLimitWait({ ...details, phase: 'resumed' });
};

export default {
  OBSERVER_TIMEOUT_MS,
  configureGitHubRateLimitWaitObserverDebug,
  withGitHubRateLimitWaitObserver,
  withoutGitHubRateLimitWaitObservers,
  hasGitHubRateLimitWaitObserver,
  notifyGitHubRateLimitWait,
  sleepThroughGitHubRateLimitWait,
};
