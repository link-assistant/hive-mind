import { formatLimitResetsAt, formatLimitResetsIn, formatLocalizedRelativeTime, formatLocalizedResetTime, localizeCompactDuration, lt, resolveLimitLocale } from './limits-i18n.lib.mjs';
import { getProgressBar } from './progress-bar.lib.mjs';

export function hasLimitPercentage(window) {
  return window?.percentage !== null && window?.percentage !== undefined;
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
 * @returns {number|null} Percentage of time passed (0-100) or null if unable to calculate
 */
export function calculateTimePassedPercentage(resetsAt, periodHours) {
  if (!resetsAt) return null;
  try {
    const now = new Date();
    const resetTime = new Date(resetsAt);
    const periodMs = periodHours * 60 * 60 * 1000; // Convert hours to milliseconds

    // Calculate when the period started
    const startTime = new Date(resetTime.getTime() - periodMs);
    // Calculate time passed and total duration
    const timePassed = now.getTime() - startTime.getTime();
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
    const timePassed = calculateTimePassedPercentage(window.resetsAt, periodHours);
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
      const relativeTime = getLocalizedRelativeReset(window, { locale });
      section += relativeTime ? `${formatLimitResetsIn(relativeTime, resetTime, { locale })}\n` : `${formatLimitResetsAt(resetTime, { locale })}\n`;
    }
  } else {
    section += `${lt('na', {}, { locale })}\n`;
  }
  return section;
}
