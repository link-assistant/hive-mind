import { hasLimitPercentage } from './limits-window-format.lib.mjs';
import { limitsAuthenticationExpired } from './usage-limits-cache.lib.mjs';

export function hasDisplayableClaudeLimits(result) {
  const usage = result?.usage;
  return Boolean(result?.success && !limitsAuthenticationExpired(result) && [usage?.currentSession, usage?.allModels, usage?.sonnetOnly].some(hasLimitPercentage));
}

export function hasPrimaryCodexLimits(result) {
  return [result?.usage?.currentSession, result?.usage?.allModels].some(hasLimitPercentage);
}

export function getDisplayableCodexMeters(result) {
  const primary = hasPrimaryCodexLimits(result);
  return (result?.additionalRateLimits ?? []).filter(meter => {
    if (primary) return hasLimitPercentage(meter.allModels) && Number(meter.allModels.percentage) > 0;
    return [meter.currentSession, meter.allModels].some(hasLimitPercentage);
  });
}

export function hasPositiveCreditBalance(credits) {
  if (!credits) return false;
  if (credits.unlimited) return true;
  const numeric = Number.parseFloat(String(credits.balance ?? '0'));
  return Number.isFinite(numeric) && numeric > 0;
}

export function hasDisplayableCodexLimits(result) {
  return Boolean(result?.success && !limitsAuthenticationExpired(result) && (hasPrimaryCodexLimits(result) || getDisplayableCodexMeters(result).length || hasPositiveCreditBalance(result.credits)));
}
