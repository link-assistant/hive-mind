// Dependency-free so the bootstrap loader and release scripts use the same policy.
import { parseIntegerEnv } from '../config/env-config.mjs';

export const networkMaxDelayMs = () => Math.min(2147483647, Math.max(1, parseIntegerEnv('HIVE_MIND_NETWORK_RETRY_MAX_DELAY_MS', 300000)));
export const networkRetryBudgetMs = () => Math.max(0, parseIntegerEnv('HIVE_MIND_NETWORK_RETRY_BUDGET_MS', 24 * 60 * 60 * 1000));

// Start before the first transfer. Charge at least the scheduled waits even
// when a custom sleeper returns early. Never schedule beyond a task deadline.
export function createNetworkRetryWindow({ networkRetryBudgetMs: budget = networkRetryBudgetMs(), now = Date.now, signal, pausedMs } = {}) {
  const started = now();
  const valid = Number.isSafeInteger(started) && Number.isSafeInteger(budget) && budget > 0 && Number.isSafeInteger(started + budget);
  const deadline = valid ? started + budget : 0;
  const hardStop = parseIntegerEnv('HIVE_MIND_DEADLINE_AT_MS', Infinity);
  const cap = networkMaxDelayMs();
  // Carry forward the latest observed or scheduled time. Clock rollback and
  // custom sleepers must never refund transfer time or a previously spent wait.
  let cursor = valid ? started : deadline;
  let wall = cursor;
  const observe = commit => {
    const current = Math.max(wall, now());
    const frozen = pausedMs?.() ?? 0;
    const active = signal?.aborted || !Number.isFinite(current) ? deadline : Math.max(cursor, current - frozen);
    const left = Math.max(0, Math.min(deadline - active, hardStop - Math.max(current, active + frozen)));
    if (commit) {
      wall = current;
      cursor = left > 0 ? active : deadline;
    }
    return Number.isFinite(left) ? left : 0;
  };
  const remaining = () => observe(true);
  const reserve = delay => {
    if (!Number.isFinite(delay) || delay < 0 || delay >= remaining()) return null;
    cursor += delay;
    return delay;
  };
  return {
    preview: () => observe(false),
    reserve,
    remaining,
    expired: () => remaining() === 0,
    next(attempt, initial = 2000, multiplier = 2) {
      const delay = Math.min(cap, Math.max(1, initial * Math.max(1, multiplier) ** (attempt - 1)));
      return reserve(delay);
    },
  };
}
