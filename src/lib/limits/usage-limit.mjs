/**
 * Usage Limit Detection Utilities
 *
 * This module provides utilities for detecting and handling usage limit errors
 * from AI tools (Claude, Codex, OpenCode).
 *
 * Related issues:
 *   - https://github.com/link-assistant/hive-mind/issues/719 (original)
 *   - https://github.com/link-assistant/hive-mind/issues/1122 (weekly limit date parsing with timezone)
 */

import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import timezone from 'dayjs/plugin/timezone.js';
import customParseFormat from 'dayjs/plugin/customParseFormat.js';

// Initialize dayjs plugins
dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(customParseFormat);

const countdown = String.raw`(?:\d+\s*[dhms]\s*)+`;
const relativeReset = new RegExp(`^(?:in\\s+)?(${countdown})$`, 'i');
const resetCountdown = new RegExp(`\\bresets\\s+in\\s+(${countdown})\\b`, 'i');
const absoluteReset = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2}| UTC)\b/i;
const explicitReset = new RegExp(`\\bresets\\s+(?:at\\s+)?(${absoluteReset.source})`, 'i');
const durationUnits = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

/**
 * Detect if an error message indicates a usage limit has been reached
 *
 * @param {string} message - Error message to analyze
 * @returns {boolean} - True if message indicates usage limit
 */
export function isUsageLimitError(message) {
  if (!message || typeof message !== 'string') {
    return false;
  }

  const lowerMessage = message.toLowerCase();

  // Check for specific usage limit patterns
  // Supports both plain string patterns (checked via .includes()) and RegExp patterns
  const patterns = [
    // Generic
    "you've hit your usage limit",
    'hit your usage limit',
    'you have exceeded your rate limit',
    'usage limit reached',
    'usage limit exceeded',
    'rate_limit_exceeded',
    'rate limit exceeded',
    'limit reached',
    'limit has been reached',
    'quota reached', // Antigravity: "Individual quota reached"
    'quota exceeded',
    // Provider-specific phrasings we've seen in the wild
    'session limit reached', // Claude
    'weekly limit reached', // Claude
    // Issue #1935: Claude surfaces 5-hour / weekly account limits as
    //   "You've hit your session limit · resets 4pm (UTC)"
    //   "You've hit your weekly limit · resets Jan 15, 8am (UTC)"
    // These arrive with api_error_status === 429 but are real usage limits with an
    // explicit reset time, so detect the "hit your <window> limit" phrasing directly
    // (independent of whether a parseable reset time is present in the message).
    'hit your session limit', // Claude 5-hour limit
    'hit your weekly limit', // Claude weekly limit
    'daily limit reached',
    'monthly limit reached',
    'billing hard limit',
    'please try again at', // Codex/OpenCode style
    'available again at',
    // Claude shows: "∙ resets 5am" or "resets Jan 15, 8am"
    // Issue #1290: Use regex to avoid false positives when "resets" appears in code output
    // (e.g., "loads a shell and resets", "Also resets drag start")
    // Only match "resets" when followed by a time-like pattern (digit or month name)
    /resets\s+(?:(?:at\s+)?[0-9]|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec))/i,
    resetCountdown,
    // Agent/OpenCode Zen specific - issue #1287
    'freeusagelimiterror', // Agent JSON error type
  ];

  return patterns.some(pattern => {
    if (pattern instanceof RegExp) {
      return pattern.test(lowerMessage);
    }
    return lowerMessage.includes(pattern);
  });
}

/**
 * Extract timezone from usage limit error message
 *
 * Extracts IANA timezone identifiers like "Europe/Berlin", "UTC", "America/New_York"
 * from messages like "resets Jan 15, 8am (Europe/Berlin)"
 *
 * @param {string} message - Error message to analyze
 * @returns {string|null} - Timezone string or null if not found
 */
export function extractTimezone(message) {
  if (!message || typeof message !== 'string') {
    return null;
  }

  // Pattern: (Timezone) - matches IANA timezone format or "UTC"
  // IANA format: Continent/City or Continent/Region/City
  const timezoneMatch = message.match(/\(([A-Za-z_]+(?:\/[A-Za-z_]+){0,2})\)/);
  if (timezoneMatch) {
    const tz = timezoneMatch[1];
    // Validate it's a recognizable timezone by trying to use it with dayjs
    try {
      const testDate = dayjs().tz(tz);
      if (testDate.isValid()) {
        return tz;
      }
    } catch {
      // Invalid timezone, return null
    }
  }

  return null;
}

/**
 * Extract reset time from usage limit error message
 *
 * Supports both time-only formats (5-hour limits) and date+time formats (weekly limits):
 * - "resets 10pm" → "10:00 PM"
 * - "resets Jan 15, 8am" → "Jan 15, 8:00 AM"
 *
 * @param {string} message - Error message to analyze
 * @param {number} detectedAt - Timestamp in milliseconds used to anchor a countdown
 * @returns {string|null} - Reset time string (UTC ISO timestamp for countdowns or absolute timestamps)
 */
export function extractResetTime(message, detectedAt = Date.now()) {
  if (!message || typeof message !== 'string') {
    return null;
  }

  // Normalize whitespace for easier matching
  const normalized = message.replace(/\s+/g, ' ');
  const providerTime = normalized.match(resetCountdown)?.[1]?.trim() ?? normalized.match(explicitReset)?.[1] ?? normalized.match(absoluteReset)?.[0] ?? normalized.trim().match(relativeReset)?.[1];
  const providerReset = parseProviderResetTime(providerTime, detectedAt);
  if (providerReset) return providerReset.toISOString();

  // Pattern 0: Weekly/long-window limit with an explicit calendar date.
  // This pattern must come FIRST so a date+time is never truncated to a bare
  // time by the time-only patterns below (Issue #1869): Codex reports weekly
  // limits as "try again at Jun 11th, 2026 12:27 AM" — keeping only "12:27 AM"
  // makes a 2-days-out weekly reset look like a same-day 5-hour reset, which
  // both mis-informs the user and triggers a far-too-early auto-resume.
  //
  // Handled shapes (keyword prefix like "resets"/"try again at" is optional —
  // the month+day+time structure is specific enough on its own):
  //   - "resets Jan 15, 8am"                 (no year, Claude weekly)
  //   - "resets January 20, 10:30am"
  //   - "try again at Jun 11th, 2026 12:27 AM" (ordinal day + year, Codex weekly)
  const monthPattern = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
  // (month) (day)[ordinal] [, year] [,] (hour)[:minute] (am|pm)
  const dateWithTimeRegex = new RegExp(`(${monthPattern})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?,?\\s+([0-9]{1,2})(?::([0-9]{2}))?\\s*([ap]m)`, 'i');
  const dateWithTime = normalized.match(dateWithTimeRegex);
  if (dateWithTime) {
    const month = dateWithTime[1];
    const day = dateWithTime[2];
    const year = dateWithTime[3]; // optional
    const hour = dateWithTime[4];
    const minute = dateWithTime[5] || '00';
    const ampm = dateWithTime[6].toUpperCase();
    // Return formatted date+time string for weekly limits, preserving the year
    // when present so the reset is anchored to the correct day rather than
    // being assumed to be "this year / next occurrence".
    return year ? `${month} ${day}, ${year}, ${hour}:${minute} ${ampm}` : `${month} ${day}, ${hour}:${minute} ${ampm}`;
  }

  // Pattern 1: "try again at 12:16 PM"
  const tryAgainMatch = normalized.match(/try again at ([0-9]{1,2}:[0-9]{2}\s*[AP]M)/i);
  if (tryAgainMatch) {
    return tryAgainMatch[1];
  }

  // Pattern 2: "available at 12:16 PM"
  const availableMatch = normalized.match(/available at ([0-9]{1,2}:[0-9]{2}\s*[AP]M)/i);
  if (availableMatch) {
    return availableMatch[1];
  }

  // Pattern 3: "reset at 12:16 PM"
  const resetMatch = normalized.match(/reset at ([0-9]{1,2}:[0-9]{2}\s*[AP]M)/i);
  if (resetMatch) {
    return resetMatch[1];
  }

  // Pattern 4: Claude-style: "resets 5am" or "resets at 5am" (no minutes)
  const resetsAmPmNoMinutes = normalized.match(/resets(?:\s+at)?\s+([0-9]{1,2})\s*([AP]M)/i);
  if (resetsAmPmNoMinutes) {
    const hour = resetsAmPmNoMinutes[1];
    const ampm = resetsAmPmNoMinutes[2].toUpperCase();
    return `${hour}:00 ${ampm}`;
  }

  // Pattern 5: Claude-style with minutes: "resets 5:00am" or "resets at 5:00 am"
  const resetsAmPmWithMinutes = normalized.match(/resets(?:\s+at)?\s+([0-9]{1,2}:[0-9]{2})\s*([AP]M)/i);
  if (resetsAmPmWithMinutes) {
    const time = resetsAmPmWithMinutes[1];
    const ampm = resetsAmPmWithMinutes[2].toUpperCase();
    return `${time} ${ampm}`;
  }

  // Pattern 6: 24-hour time: "resets 17:00" or "resets at 05:00"
  const resets24h = normalized.match(/resets(?:\s+at)?\s+([0-2]?[0-9]):([0-5][0-9])\b/i);
  if (resets24h) {
    let hour = parseInt(resets24h[1], 10);
    const minute = resets24h[2];
    const ampm = hour >= 12 ? 'PM' : 'AM';
    if (hour === 0)
      hour = 12; // 0 -> 12 AM
    else if (hour > 12) hour -= 12; // 13-23 -> 1-11 PM
    return `${hour}:${minute} ${ampm}`;
  }

  // Pattern 7: "resets 5am" written without space (already partially covered) – ensure we catch compact forms
  const resetsCompact = normalized.match(/resets(?:\s+at)?\s*([0-9]{1,2})(?::([0-9]{2}))?\s*([ap]m)/i);
  if (resetsCompact) {
    const hour = resetsCompact[1];
    const minute = resetsCompact[2] || '00';
    const ampm = resetsCompact[3].toUpperCase();
    return `${hour}:${minute} ${ampm}`;
  }

  // Pattern 8: standalone time like "12:16 PM" (less reliable, so last)
  const timeMatch = normalized.match(/\b([0-9]{1,2}:[0-9]{2}\s*[AP]M)\b/i);
  if (timeMatch) {
    // Normalize spacing in AM/PM
    const t = timeMatch[1].replace(/\s*([AP]M)/i, ' $1');
    return t;
  }

  return null;
}

/**
 * Detect usage limit error and extract all relevant information
 *
 * @param {string} message - Error message to analyze
 * @returns {Object} - { isUsageLimit: boolean, resetTime: string|null, timezone: string|null }
 */
export function detectUsageLimit(message, detectedAt = Date.now()) {
  const isUsageLimit = isUsageLimitError(message);
  const resetTime = isUsageLimit ? extractResetTime(message, detectedAt) : null;
  const timezone = isUsageLimit ? extractTimezone(message) : null;

  return {
    isUsageLimit,
    resetTime,
    timezone,
  };
}

function parseProviderResetTime(value, detectedAt) {
  if (!value) return null;
  const duration = value.match(relativeReset)?.[1];
  if (duration) {
    let ms = 0;
    for (const [, amount, unit] of duration.matchAll(/(\d+)\s*([dhms])/gi)) {
      ms += Number(amount) * durationUnits[unit.toLowerCase()];
    }
    const reset = dayjs.utc(detectedAt + ms);
    return reset.isValid() ? reset : null;
  }
  if (value.match(absoluteReset)?.[0] !== value) return null;
  const reset = dayjs.utc(value.replace(/ UTC$/i, 'Z').replace(' ', 'T'));
  return reset.isValid() ? reset : null;
}

/**
 * Parse time string and convert to dayjs object using dayjs custom parse format
 *
 * Supports these formats:
 * - Absolute ISO/UTC date or relative countdown such as "in 3h 5m 57s"
 * - Time only: "11:00 PM" → today or tomorrow at that time
 * - Date+time: "Jan 15, 8:00 AM" → specific date at that time
 *
 * Uses dayjs customParseFormat plugin for cleaner parsing.
 *
 * @param {string} timeStr - Reset time string
 * @param {string|null} tz - Optional IANA timezone (e.g., "Europe/Berlin")
 * @param {number} detectedAt - Timestamp in milliseconds used to anchor a countdown
 * @returns {dayjs.Dayjs|null} - dayjs object or null if parsing fails
 */
export function parseResetTime(timeStr, tz = null, detectedAt = Date.now()) {
  if (!timeStr || typeof timeStr !== 'string') {
    return null;
  }

  const providerReset = parseProviderResetTime(timeStr.trim(), detectedAt);
  if (providerReset) return providerReset;
  const now = dayjs(detectedAt);

  // Normalize "Sept" to "Sep" for dayjs compatibility
  const normalized = timeStr.replace(/\bSept\b/gi, 'Sep');

  // Try date+time formats using dayjs custom parse
  // dayjs uses: MMM=Jan, MMMM=January, D=day, YYYY=year, h=12-hour, mm=minutes, A=AM/PM
  // Year-bearing formats are tried first so an explicit year (Codex weekly
  // limits, Issue #1869) is honored instead of being dropped to the current year.
  const dateTimeFormats = ['MMM D, YYYY, h:mm A', 'MMMM D, YYYY, h:mm A', 'MMM D, h:mm A', 'MMMM D, h:mm A'];

  for (const format of dateTimeFormats) {
    let parsed;
    if (tz) {
      try {
        // Parse in the specified timezone
        parsed = dayjs.tz(normalized, format, tz);
      } catch {
        parsed = dayjs(normalized, format);
      }
    } else {
      parsed = dayjs(normalized, format);
    }

    if (parsed.isValid()) {
      // When the format omits the year, dayjs defaults to the current year, so a
      // past date should roll forward to next year. When an explicit year is
      // present (Issue #1869), trust it verbatim and never bump it.
      const hasExplicitYear = format.includes('YYYY');
      if (!hasExplicitYear && parsed.isBefore(now)) {
        parsed = parsed.add(1, 'year');
      }
      return parsed;
    }
  }

  const clock = normalized.trim().match(/^(1[0-2]|0?[1-9]):([0-5]\d)\s*(am|pm)$/i);
  if (clock) {
    const hour = (Number(clock[1]) % 12) + (clock[3].toLowerCase() === 'pm' ? 12 : 0);
    const zoned = ms => (tz ? dayjs(ms).tz(tz) : dayjs(ms));
    try {
      const local = zoned(detectedAt);
      // Use UTC only as a calendar. Try both offsets around a transition,
      // choosing the first future occurrence on a fold and skipping a gap.
      const today = Date.UTC(local.year(), local.month(), local.date(), hour, Number(clock[2]));
      for (let day = 0; day < 3; day++) {
        const wall = today + day * 86400000;
        const offsets = new Set([-1, 0, 1].map(delta => zoned(wall + delta * 86400000).utcOffset()));
        for (const offset of [...offsets].sort((a, b) => b - a)) {
          const instant = wall - offset * 60000;
          if (instant >= detectedAt && zoned(instant).utcOffset() === offset) return zoned(instant);
        }
      }
    } catch {
      if (tz) return parseResetTime(timeStr, null, detectedAt);
    }
  }

  return null;
}

/**
 * Format relative time (e.g., "in 1h 23m")
 *
 * Uses dayjs for accurate time difference calculations.
 * Accepts both Date objects and dayjs objects.
 *
 * @param {Date|dayjs.Dayjs} resetDate - Date or dayjs object for reset time
 * @returns {string} - Formatted relative time string
 */
export function formatRelativeTime(resetDate) {
  // Accept both Date objects and dayjs objects
  let resetDayjs;
  if (resetDate instanceof Date) {
    resetDayjs = dayjs(resetDate);
  } else if (dayjs.isDayjs(resetDate)) {
    resetDayjs = resetDate;
  } else {
    return '';
  }

  if (!resetDayjs.isValid()) {
    return '';
  }

  const now = dayjs();
  const diffMs = resetDayjs.diff(now);

  if (diffMs <= 0) {
    return 'now';
  }

  const totalMinutes = Math.floor(diffMs / (1000 * 60));
  const totalHours = Math.floor(totalMinutes / 60);
  const totalDays = Math.floor(totalHours / 24);

  const days = totalDays;
  const hours = totalHours % 24;
  const minutes = totalMinutes % 60;

  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0 || parts.length === 0) parts.push(`${minutes}m`);

  return `in ${parts.join(' ')}`;
}

/**
 * Format reset time with relative time and UTC time
 * Example: "in 1h 23m (Jan 15, 7:00 AM UTC)"
 *
 * Uses dayjs for proper timezone conversion to UTC.
 *
 * @param {string} resetTime - Reset time string
 * @param {string|null} timezone - Optional IANA timezone (e.g., "Europe/Berlin")
 * @param {number} detectedAt - Timestamp in milliseconds used to anchor a countdown
 * @returns {string} - Formatted string with relative and absolute UTC time
 */
export function formatResetTimeWithRelative(resetTime, timezone = null, detectedAt = Date.now()) {
  if (!resetTime) {
    return resetTime;
  }

  const resetDate = parseResetTime(resetTime, timezone, detectedAt);
  if (!resetDate) {
    // If we can't parse it, return the original time
    return resetTime;
  }

  const relativeTime = formatRelativeTime(resetDate);

  // Convert to UTC and format
  const utcDate = resetDate.utc();
  const utcTimeStr = utcDate.format('MMM D, h:mm A [UTC]');

  return `${relativeTime} (${utcTimeStr})`;
}

/**
 * Format usage limit error message for console output
 *
 * @param {Object} options - Formatting options
 * @param {string} options.tool - Tool name (claude, codex, opencode, agent, gemini)
 * @param {string|null} options.resetTime - Time when limit resets
 * @param {string|null} options.sessionId - Session ID for resuming
 * @param {string|null} options.resumeCommand - Interactive resume command (legacy, for backward compatibility)
 * @param {string|null} options.interactiveResumeCommand - Command to resume in interactive mode (claude)
 * @param {string|null} options.autonomousResumeCommand - Command to resume in autonomous mode (claude)
 * @param {string|null} options.solveResumeCommand - Command to resume the full solve.mjs flow
 *   (works for every supported tool, including codex/gemini/etc.)
 * @returns {string[]} - Array of formatted message lines
 */
export function formatUsageLimitMessage({ tool, resetTime, sessionId, resumeCommand, interactiveResumeCommand, autonomousResumeCommand, solveResumeCommand }) {
  const lines = ['', '⏳ Usage Limit Reached!', '', `Your ${tool || 'AI tool'} usage limit has been reached.`];

  if (resetTime) {
    lines.push(`The limit will reset at: ${resetTime}`);
  } else {
    lines.push('Please wait for the limit to reset.');
  }

  // Support both new (dual command) and legacy (single command) formats
  const interactiveCmd = interactiveResumeCommand || resumeCommand;

  if (sessionId && (interactiveCmd || autonomousResumeCommand || solveResumeCommand)) {
    lines.push('');
    lines.push(`📌 Session ID: ${sessionId}`);
    lines.push('');
    lines.push('To resume this session after the limit resets:');
    if (interactiveCmd) {
      lines.push('');
      lines.push('   Interactive mode (opens Claude Code for user interaction):');
      lines.push(`   ${interactiveCmd}`);
    }
    if (autonomousResumeCommand) {
      lines.push('');
      lines.push('   Autonomous mode (continues work without user interaction):');
      lines.push(`   ${autonomousResumeCommand}`);
    }
    if (solveResumeCommand) {
      lines.push('');
      lines.push('   Solve resume mode (re-enters the full solve flow, preserves tool/model/dir):');
      lines.push(`   ${solveResumeCommand}`);
    }
  }

  lines.push('');

  return lines;
}

/**
 * Check if a message contains both usage limit error and is in JSON format
 * Useful for parsing structured error responses
 *
 * @param {string} line - Line to check
 * @returns {Object|null} - Parsed JSON object if valid, null otherwise
 */
export function parseUsageLimitJson(line) {
  try {
    const data = JSON.parse(line);

    // Check for error in JSON
    if (data.type === 'error' && data.message) {
      if (isUsageLimitError(data.message)) {
        return {
          type: 'error',
          message: data.message,
          limitInfo: detectUsageLimit(data.message),
        };
      }
    }

    // Check for turn.failed with error
    if (data.type === 'turn.failed' && data.error && data.error.message) {
      if (isUsageLimitError(data.error.message)) {
        return {
          type: 'turn.failed',
          message: data.error.message,
          limitInfo: detectUsageLimit(data.error.message),
        };
      }
    }

    return null;
  } catch {
    return null;
  }
}
