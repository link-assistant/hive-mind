import { hasLimitPercentage } from './window-format.mjs';
import { limitsAuthenticationExpired } from './usage-limits-cache.mjs';

export function hasDisplayableClaudeLimits(result) {
  const usage = result?.usage;
  return Boolean(result?.success && !limitsAuthenticationExpired(result) && [usage?.currentSession, usage?.allModels, usage?.sonnetOnly].some(hasLimitPercentage));
}

export function hasPrimaryCodexLimits(result) {
  return [result?.usage?.currentSession, result?.usage?.allModels].some(hasLimitPercentage);
}

export function getDisplayableCodexMeters(result) {
  const primary = hasPrimaryCodexLimits(result);
  if (!Array.isArray(result?.additionalRateLimits)) return [];
  return result.additionalRateLimits.filter(meter => {
    if (!meter || typeof meter !== 'object') return false;
    if (primary) return hasLimitPercentage(meter.allModels) && Number(meter.allModels.percentage) > 0;
    return [meter.currentSession, meter.allModels].some(hasLimitPercentage);
  });
}

export function hasPositiveCreditBalance(credits) {
  if (!credits) return false;
  if (credits.unlimited === true) return true;
  if (credits.unlimited != null && credits.unlimited !== false) return false;
  const { balance } = credits;
  if (typeof balance !== 'number' && !(typeof balance === 'string' && /^\d+(?:\.\d+)?$/u.test(balance.trim()))) return false;
  const numeric = Number(balance);
  return Number.isFinite(numeric) && numeric > 0;
}

export function hasDisplayableCodexLimits(result) {
  return Boolean(result?.success && !limitsAuthenticationExpired(result) && (hasPrimaryCodexLimits(result) || getDisplayableCodexMeters(result).length || hasPositiveCreditBalance(result.credits)));
}
