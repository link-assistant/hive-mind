// CI helpers must be able to retry GitHub calls without first fetching
// the solver's dynamic dependencies from a public CDN.
import { parseIntegerEnv, parseNumberEnv, warnExplicitEnv } from '../../config/env-config.mjs';

const explicitLimits = new Set();
function parseIntWithDefault(key, fallback) {
  const value = parseIntegerEnv(key, fallback);
  // Node turns overflowing single timeouts into a one millisecond timer.
  const maximum = key.endsWith('_DELAY_MS') ? 2147483647 : Number.MAX_SAFE_INTEGER;
  if (value < 0 || value > maximum) {
    warnExplicitEnv(key, 'retry-range', `[config] ${key} must be between 0 and ${maximum}. Using default ${fallback}.`);
    return fallback;
  }
  if (/^[+-]?\d+$/.test(process.env[key]?.trim()) && Number(process.env[key]) === value) explicitLimits.add(key);
  return value;
}

function retryMultiplier() {
  const key = 'HIVE_MIND_RETRY_BACKOFF_MULTIPLIER';
  const multiplier = parseNumberEnv(key, 2);
  if (multiplier >= 1) return multiplier;
  warnExplicitEnv(key, 'retry-range', '[config] HIVE_MIND_RETRY_BACKOFF_MULTIPLIER must be at least one. Using default 2.');
  return 2;
}

// Auto-resume on limit reset configurations
// See: https://github.com/link-assistant/hive-mind/issues/1152
// See: https://github.com/link-assistant/hive-mind/issues/1236
export const limitReset = {
  // Buffer time to wait after limit reset (in milliseconds)
  // Default: 10 minutes - accounts for server time differences and API propagation delays
  // Increased from 5 to 10 minutes to reduce risk of hitting limits again immediately
  // See: https://github.com/link-assistant/hive-mind/issues/1236
  bufferMs: parseIntWithDefault('HIVE_MIND_LIMIT_RESET_BUFFER_MS', 10 * 60 * 1000),
  // Random jitter added to buffer to avoid thundering herd problem (in milliseconds)
  // When multiple instances wait for the same limit reset, jitter distributes their
  // resume times to reduce simultaneous API load
  // Default: 5 minutes (0 to 5 minutes random) - total wait after reset: 10-15 minutes
  // See: https://github.com/link-assistant/hive-mind/issues/1236
  jitterMs: parseIntWithDefault('HIVE_MIND_LIMIT_RESET_JITTER_MS', 5 * 60 * 1000),
};

// Default counts apply to service errors. Explicit environment or runtime
// overrides also cap connection retries within the network window.
const gitDefaults = { maxGitHubTransientRetries: 6, maxGitRetries: 5 };
export function networkAttemptLimit(key) {
  const variable = key === 'maxGitRetries' ? 'HIVE_MIND_MAX_GIT_RETRIES' : 'HIVE_MIND_MAX_GITHUB_TRANSIENT_RETRIES';
  return explicitLimits.has(variable) || retryLimits[key] !== gitDefaults[key] ? retryLimits[key] : Infinity;
}

// Retry configurations
// Issue #1331: All API error types use unified retry parameters (exponential backoff, session preserved).
// Issue #2169: the retry window is now governed by a *total time budget* (default 12 hours) rather
// than by the retry count alone. A provider outage can last many hours; the previous 10-retry cap
// with a 2-minute initial delay gave up after ~3.5 hours. The count caps below are kept as
// backstops against runaway loops — the budget is the knob operators are expected to tune.
export const retryLimits = {
  maxForkRetries: parseIntWithDefault('HIVE_MIND_MAX_FORK_RETRIES', 5),
  maxVerifyRetries: parseIntWithDefault('HIVE_MIND_MAX_VERIFY_RETRIES', 5),
  maxApiRetries: parseIntWithDefault('HIVE_MIND_MAX_API_RETRIES', 3),
  // Issue #2168: GitHub's own 5xx / GraphQL-internal failures ("Something went
  // wrong while executing your query") are usually over within seconds, but 3
  // attempts at 1s+2s was too tight to ride one out. These budgets are used by
  // `ghWithRateLimitRetry` for the transient (non-rate-limit) branch.
  maxGitHubTransientRetries: parseIntWithDefault('HIVE_MIND_MAX_GITHUB_TRANSIENT_RETRIES', gitDefaults.maxGitHubTransientRetries),
  initialGitHubTransientDelayMs: parseIntWithDefault('HIVE_MIND_INITIAL_GITHUB_TRANSIENT_DELAY_MS', 2000),
  // Issue #2168: network-facing git operations (push/fetch/clone) get the same
  // treatment via `gitCmdRetry` in src/lib.mjs.
  maxGitRetries: parseIntWithDefault('HIVE_MIND_MAX_GIT_RETRIES', gitDefaults.maxGitRetries),
  retryBackoffMultiplier: retryMultiplier(),
  // Unified retry config for all transient API errors (Overloaded, 503, Internal Server Error)
  // Issue #2169: count backstop only. With the defaults below (3 min → 30 min backoff) the 12-hour
  // budget is exhausted after ~26 retries, so this cap never fires unless an operator shortens the
  // delays. Lower it (e.g. HIVE_MIND_MAX_TRANSIENT_ERROR_RETRIES=5) to fail faster than the budget.
  maxTransientErrorRetries: parseIntWithDefault('HIVE_MIND_MAX_TRANSIENT_ERROR_RETRIES', 100),
  // Issue #2169: "minimum of 3 minutes" — the first (and therefore smallest) transient backoff.
  initialTransientErrorDelayMs: parseIntWithDefault('HIVE_MIND_INITIAL_TRANSIENT_ERROR_DELAY_MS', 3 * 60 * 1000), // 3 minutes
  maxTransientErrorDelayMs: parseIntWithDefault('HIVE_MIND_MAX_TRANSIENT_ERROR_DELAY_MS', 30 * 60 * 1000), // 30 minutes
  // Issue #2169: total wall-clock budget for transient-API-error retries, measured from the first
  // retry of a run. Retrying stops as soon as the *next* backoff would push the run past this
  // window. Set to 0 to disable the budget and fall back to the count cap alone.
  transientErrorRetryBudgetMs: parseIntWithDefault('HIVE_MIND_TRANSIENT_ERROR_RETRY_BUDGET_MS', 12 * 60 * 60 * 1000), // 12 hours
  // Issue #2169: floor applied to every transient backoff, including operator-supplied initial
  // delays. Keeps a misconfigured 5-second delay from hammering an API that is already struggling.
  minTransientErrorDelayMs: parseIntWithDefault('HIVE_MIND_MIN_TRANSIENT_ERROR_DELAY_MS', 3 * 60 * 1000), // 3 minutes
  // Issue #2169: stream startup/activity timeouts keep their own (short) count cap. They use 30s–2min
  // backoffs and force-kill the CLI, so they must not inherit the 100-retry transient backstop.
  maxStreamTimeoutRetries: parseIntWithDefault('HIVE_MIND_MAX_STREAM_TIMEOUT_RETRIES', 10),
  // Issue #4053: an authentication failure the provider did not explicitly confirm (a generic
  // `authentication_failed`/403, or an edge page such as "403 Attention Required! | Cloudflare")
  // is retried a few times before the run is stopped as an access block. When the provider status
  // page reports an incident or a degraded component, the normal transient budget applies instead.
  maxAuthFailureRetries: parseIntWithDefault('HIVE_MIND_MAX_AUTH_FAILURE_RETRIES', 3),
  initialAuthFailureRetryDelayMs: parseIntWithDefault('HIVE_MIND_INITIAL_AUTH_FAILURE_RETRY_DELAY_MS', 60 * 1000), // 1 minute
  maxAuthFailureRetryDelayMs: parseIntWithDefault('HIVE_MIND_MAX_AUTH_FAILURE_RETRY_DELAY_MS', 10 * 60 * 1000), // 10 minutes
  // Issue #2037: When a "model is at capacity" error triggers a switch to a *different*
  // fallback model, the long transient backoff is wasteful — the different model is
  // available now, so retry almost immediately instead of stalling for minutes.
  modelSwitchRetryDelayMs: parseIntWithDefault('HIVE_MIND_MODEL_SWITCH_RETRY_DELAY_MS', 5 * 1000), // 5 seconds
  // Issue #2037 (review): On a "model is at capacity" error, retry the *originally
  // requested* model a few times with exponential backoff before falling back to a
  // different (less-preferred) model. Capacity errors are often short-lived, so giving
  // the preferred model several chances keeps the run on the model the user asked for.
  // Only once these retries are exhausted do we step to the next-closest fallback model.
  capacityRetriesBeforeFallback: parseIntWithDefault('HIVE_MIND_CAPACITY_RETRIES_BEFORE_FALLBACK', 5),
  initialCapacityRetryDelayMs: parseIntWithDefault('HIVE_MIND_INITIAL_CAPACITY_RETRY_DELAY_MS', 15 * 1000), // 15 seconds
  maxCapacityRetryDelayMs: parseIntWithDefault('HIVE_MIND_MAX_CAPACITY_RETRY_DELAY_MS', 4 * 60 * 1000), // 4 minutes
  // Request timeout retry configuration (Issue #1353)
  // Network timeouts need longer waits than API errors — Claude CLI already exhausted its own retries
  // Issue #2169: count backstop only — the shared 12-hour budget governs when to stop.
  maxRequestTimeoutRetries: parseIntWithDefault('HIVE_MIND_MAX_REQUEST_TIMEOUT_RETRIES', 100),
  initialRequestTimeoutDelayMs: parseIntWithDefault('HIVE_MIND_INITIAL_REQUEST_TIMEOUT_DELAY_MS', 5 * 60 * 1000), // 5 minutes
  maxRequestTimeoutDelayMs: parseIntWithDefault('HIVE_MIND_MAX_REQUEST_TIMEOUT_DELAY_MS', 60 * 60 * 1000), // 1 hour
  // Not-retryable error fail-fast configuration (Issue #1437)
  // When the API sends x-should-retry: false AND retries make no progress (num_turns <= 1),
  // stop retrying after this many attempts to avoid a stuck loop with no recovery prospects.
  // Default: 5 — retry generously even when API signals not retryable, since the signal can be wrong
  // for transient backend glitches (e.g. overloaded errors observed as non-retryable 500s).
  maxNotRetryableAttempts: parseIntWithDefault('HIVE_MIND_MAX_NOT_RETRYABLE_ATTEMPTS', 5),
  // Corrupted extended-thinking-block recovery (Issue #1834)
  // When Claude Code returns a 400 "`thinking` or `redacted_thinking` blocks ... cannot be modified",
  // the on-disk session is permanently un-resumable (upstream anthropics/claude-code#63147: the
  // transcript stores thinking text as "" but keeps the original signature, so every resumed turn
  // fails signature validation). The only recovery is to discard the session and start a fresh one
  // (equivalent to `/clear`). Cap fresh restarts to avoid expensive re-run loops.
  maxThinkingBlockRestarts: parseIntWithDefault('HIVE_MIND_MAX_THINKING_BLOCK_RESTARTS', 2),
  // PR #1835 feedback: "in case of this specific error we should try resume first, and if not
  // possible try to restart." Before discarding the session we first attempt to resume it this many
  // times (context-preserving). Only after these resume attempts also fail do we fall back to a
  // fresh restart. Default: 1 — one cheap resume attempt, then escalate to a fresh session.
  maxThinkingBlockResumes: parseIntWithDefault('HIVE_MIND_MAX_THINKING_BLOCK_RESUMES', 1),
};
