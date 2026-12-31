// Dependency-free so the bootstrap loader and release scripts use the same policy.
import { parseIntegerEnv } from '../config/env-config.mjs';

export const networkMaxDelayMs = () => Math.min(2147483647, Math.max(1, parseIntegerEnv('HIVE_MIND_NETWORK_RETRY_MAX_DELAY_MS', 300000)));
export const networkRetryBudgetMs = () => Math.max(0, parseIntegerEnv('HIVE_MIND_NETWORK_RETRY_BUDGET_MS', 24 * 60 * 60 * 1000));

// Start before the first transfer. Charge at least the scheduled waits even
// when a custom sleeper returns early. Never schedule beyond a task deadline.
export function createNetworkRetryWindow({ networkRetryBudgetMs: budget = networkRetryBudgetMs(), now = Date.now, signal } = {}) {
  const started = now();
  const valid = Number.isSafeInteger(started) && Number.isSafeInteger(budget) && budget > 0 && Number.isSafeInteger(started + budget);
  const deadline = valid ? Math.min(started + budget, parseIntegerEnv('HIVE_MIND_DEADLINE_AT_MS', Infinity)) : 0;
  const cap = networkMaxDelayMs();
  // Carry forward the latest observed or scheduled time. Clock rollback and
  // custom sleepers must never refund transfer time or a previously spent wait.
  let cursor = valid ? started : deadline;
  const remaining = () => {
    const current = now();
    cursor = signal?.aborted || !Number.isFinite(current) ? deadline : Math.max(cursor, current);
    return Math.max(0, deadline - cursor);
  };
  const reserve = delay => {
    if (!Number.isFinite(delay) || delay < 0 || delay >= remaining()) return null;
    cursor += delay;
    return delay;
  };
  return {
    reserve,
    remaining,
    expired: () => remaining() === 0,
    next(attempt, initial = 2000, multiplier = 2) {
      const delay = Math.min(cap, Math.max(1, initial * Math.max(1, multiplier) ** (attempt - 1)));
      return reserve(delay);
    },
  };
}
