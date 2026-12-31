/**
 * Renders the Telegram Bot API section of `/limits` (issue #2070).
 *
 * The section shows exactly one bar, for the window closest to refusing the next
 * request, because Telegram enforces several limits at once and only the tightest
 * one can stop the bot. See lib/telegram/rate-limit.mjs for how the windows are
 * measured and corrected.
 */

import { localizeCompactDuration, lt } from '../limits/i18n.mjs';
import { getProgressBar } from '../logging/progress-bar.mjs';

const FULL_PERCENTAGE = 100;

/**
 * Format a `retry_after` countdown.
 * Telegram's values span three orders of magnitude — routine flood control returns
 * ~10s, while repeat offences have been observed returning 2282s and above — so
 * the countdown has to carry hours, not just seconds.
 * @see https://github.com/tdlib/telegram-bot-api/issues/184
 */
export function formatRetryDuration(seconds, options = {}) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const parts = [];
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainingSeconds = total % 60;
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (remainingSeconds > 0 || parts.length === 0) parts.push(`${remainingSeconds}s`);
  return localizeCompactDuration(parts.join(' '), options);
}

function formatThrottledLabel(lastRateLimit, options) {
  const label = lt('telegram_flood_control', {}, options);
  const seconds = lastRateLimit?.retryRemainingSeconds;
  if (!seconds) return label;
  return `${label}, ${lt('telegram_retry_in', { duration: formatRetryDuration(seconds, options) }, options)}`;
}

function formatUsageLine(display, options) {
  const requests = lt('telegram_requests', { used: display.used, limit: display.limit }, options);
  if (options.compact) return requests;
  // Say so when the number came from Telegram refusing or accepting a call,
  // rather than from the documentation, since the two disagree in practice.
  const source = display.limitSource === 'observed' ? ` (${lt('telegram_observed_limit', {}, options)})` : '';
  return `${requests}${source}, ${lt('telegram_peak', { peak: display.peak }, options)}`;
}

// Issue #2571: "Last 429: editMessageText" alone could not tell an operator
// whether the refusal was a minute or a day ago, or how long Telegram asked for.
function formatLastRateLimitLine(lastRateLimit, options) {
  const { method, ageSeconds, retryAfterSeconds } = lastRateLimit;
  if (!Number.isFinite(ageSeconds)) return lt('telegram_last_rate_limit', { method }, options);
  const line = lt('telegram_last_refusal', { method, ago: formatRetryDuration(ageSeconds, options) }, options);
  return retryAfterSeconds ? `${line}, ${lt('telegram_retry_after', { duration: formatRetryDuration(retryAfterSeconds, options) }, options)}` : line;
}

// Issue #2571: how much the bot held itself back, so restraint is visible
// rather than only the 429s it failed to prevent.
function formatRestraintLine(telegramRateLimit, options) {
  const delayed = telegramRateLimit.delayedRequests || 0;
  const held = telegramRateLimit.heldRequests || 0;
  const retried = telegramRateLimit.retriedRequests || 0;
  if (delayed + held + retried === 0) return null;
  return lt('telegram_restraint', { delayed, held, retried }, options);
}

/**
 * @param {object|null} telegramRateLimit - Snapshot from TelegramRateLimitTracker
 * @param {object} options - { locale }
 * @returns {string|null} Section text, or null when there is nothing measured yet
 */
export function formatTelegramLimitsSection(telegramRateLimit, options = {}) {
  const display = telegramRateLimit?.display;
  if (!display) return null;

  const locale = options?.locale || null;
  const lastRateLimit = telegramRateLimit.lastRateLimit || null;
  // While retry_after is still counting down, the rolling windows are the wrong
  // thing to report: Telegram has already said no, whatever they estimate. Show
  // the refusal, and let the bar fall back to measured usage once it expires.
  const throttled = Boolean(telegramRateLimit.throttled);
  const usedPercentage = throttled ? FULL_PERCENTAGE : display.usedPercentage;
  const label = throttled ? formatThrottledLabel(lastRateLimit, { locale }) : lt(`telegram_scope_${display.id}`, {}, { locale });
  const suffix = usedPercentage >= FULL_PERCENTAGE ? ' ⚠️' : ` ${lt('used', {}, { locale })}`;

  let section = `${lt('telegram_api', {}, { locale })}\n`;
  if (options.compact) {
    section += `${getProgressBar(usedPercentage)} ${usedPercentage}%${suffix}\n${formatUsageLine(display, options)}\n`;
    if (throttled) section += '⚠️ ' + label + '\n';
    else if (display.id === 'group') section += lt('busiest', {}, { locale }) + '\n';
    return section;
  }
  section += `${getProgressBar(usedPercentage)} ${usedPercentage}%${suffix} (${label})\n`;
  section += `${formatUsageLine(display, { locale })}\n`;
  section += `${lt('telegram_rate_limit_responses', { count: telegramRateLimit.rateLimitResponses }, { locale })}\n`;
  if (display.id === 'group') section += lt('busiest', {}, { locale }) + '\n';
  if (telegramRateLimit.currentChat) section += lt('telegram_current_chat', { count: telegramRateLimit.currentChat.used }, { locale }) + '\n';
  if (telegramRateLimit.retries) section += lt('telegram_retry_causes', telegramRateLimit.retries, { locale }) + '\n';
  if (lastRateLimit) section += `${formatLastRateLimitLine(lastRateLimit, { locale })}\n`;
  const restraint = formatRestraintLine(telegramRateLimit, { locale });
  if (restraint) section += `${restraint}\n`;
  return section;
}

export default { formatRetryDuration, formatTelegramLimitsSection };
