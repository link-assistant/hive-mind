import { formatLimitResetsAt, formatLimitResetsIn, formatLocalizedRelativeTime, formatLocalizedResetTime, localizeCompactDuration, lt, resolveLimitLocale } from './limits-i18n.lib.mjs';
import { getProgressBar } from './progress-bar.lib.mjs';

export function hasLimitPercentage(window) {
  const value = window?.percentage;
  return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value));
}

export function getLocalizedResetTime(window, options = {}) {
  if (!window) return null;
  return formatLocalizedResetTime(window.resetsAt, true, options) || window.resetTime || null;
}

export function getLocalizedRelativeReset(window, options = {}, fallbackRelative = null) {
  return formatLocalizedRelativeTime(window?.resetsAt, options) || localizeCompactDuration(fallbackRelative, options);
}

/**
 * Calculate the percentage of time that has passed in a period
 * @param {string} resetsAt - ISO date string when the period resets
 * @param {number} periodHours - Total duration of the period in hours (5 for session, 168 for week)
 * @param {Date|string|number} [now] - Time the window was observed
 * @returns {number|null} Percentage of time passed (0-100) or null if unable to calculate
 */
export function calculateTimePassedPercentage(resetsAt, periodHours, now = Date.now()) {
  if (!resetsAt) return null;
  try {
    const resetTime = new Date(resetsAt);
    const periodMs = periodHours * 60 * 60 * 1000; // Convert hours to milliseconds

    // Calculate when the period started
    const startTime = new Date(resetTime.getTime() - periodMs);
    // Calculate time passed and total duration
    const timePassed = new Date(now).getTime() - startTime.getTime();
    if (!Number.isFinite(timePassed)) return null;
    const percentage = Math.max(0, Math.min(100, (timePassed / periodMs) * 100));
    return Math.round(percentage);
  } catch {
    return null;
  }
}

export function formatThresholdProgress(percentage, threshold, locale, displayedPercentage = Math.floor(percentage * 10) / 10) {
  const bar = getProgressBar(percentage, threshold);
  const suffix = percentage >= threshold ? ' ⚠️' : ` ${lt('used', {}, { locale })}`;
  return `${bar} ${displayedPercentage}%${suffix}\n`;
}

export function formatLimitWindowSection(label, window, periodHours, threshold, options = {}) {
  const locale = resolveLimitLocale(options);
  let section = `${label}\n`;
  if (hasLimitPercentage(window)) {
    const windowSeconds = Number(window.windowSeconds);
    const durationHours = Number.isFinite(windowSeconds) && windowSeconds > 0 ? windowSeconds / 3600 : periodHours;
    const timePassed = calculateTimePassedPercentage(window.resetsAt, durationHours, options?.now ?? undefined);
    if (timePassed !== null) {
      section += `${getProgressBar(timePassed)} ${timePassed}% ${lt('passed', {}, { locale })}\n`;
    }

    const percentage = Number(window.percentage);
    const wholePercent = Math.floor(percentage);
    // Keep a fractional value visible when flooring would hide a threshold crossing.
    const displayedPercentage = wholePercent < threshold && percentage >= threshold ? percentage : wholePercent;
    section += formatThresholdProgress(percentage, threshold, locale, displayedPercentage);
    const resetTime = getLocalizedResetTime(window, { locale });
    if (resetTime) {
      const relativeTime = getLocalizedRelativeReset(window, { locale, now: options?.now });
      section += relativeTime ? `${formatLimitResetsIn(relativeTime, resetTime, { locale })}\n` : `${formatLimitResetsAt(resetTime, { locale })}\n`;
    }
  } else {
    section += `${lt('na', {}, { locale })}\n`;
  }
  return section;
}

export function formatGroupedLimitWindows(groups = [], options = {}) {
  return groups
    .map(({ name, windows }) => {
      const sections = windows.map(window => formatLimitWindowSection(lt(window.labelKey, {}, options), window, window.windowSeconds / 3600, window.threshold, options).trimEnd());
      return [name, sections.join('\n\n')].join('\n');
    })
    .join('\n\n');
}
