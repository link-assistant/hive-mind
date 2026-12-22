// Dependency-free so the bootstrap loader and release scripts use the same policy.
import { parseIntegerEnv } from '../config/env-config.mjs';

export const networkMaxDelayMs = () => Math.min(2147483647, Math.max(1, parseIntegerEnv('HIVE_MIND_NETWORK_RETRY_MAX_DELAY_MS', 300000)));
export const networkRetryBudgetMs = () => Math.max(0, parseIntegerEnv('HIVE_MIND_NETWORK_RETRY_BUDGET_MS', 24 * 60 * 60 * 1000));

// Start before the first transfer. Charge at least the scheduled waits even
// when a custom sleeper returns early. Never schedule beyond a task deadline.
export function createNetworkRetryWindow({ networkRetryBudgetMs: budget = networkRetryBudgetMs(), now = Date.now, signal } = {}) {
  const started = now();
  const deadline = Math.min(started + budget, parseIntegerEnv('HIVE_MIND_DEADLINE_AT_MS', Infinity));
  const cap = networkMaxDelayMs();
  let scheduled = 0;
  const remaining = () => Math.max(0, deadline - Math.max(now(), started + scheduled));
  return {
    remaining,
    expired: () => signal?.aborted || now() >= deadline,
    next(attempt, initial = 2000, multiplier = 2) {
      const delay = Math.min(cap, Math.max(1, initial * Math.max(1, multiplier) ** (attempt - 1)));
      if (signal?.aborted || !Number.isFinite(delay) || delay >= remaining()) return null;
      scheduled += delay;
      return delay;
    },
  };
}
