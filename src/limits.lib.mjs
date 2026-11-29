#!/usr/bin/env node
/**
 * Claude usage limits library
 * Provides functions to fetch and parse Claude usage limits via OAuth API
 */

import { resolveClaudeCredentialDirectory } from './claude-paths.lib.mjs';
import { resolveClaudeAuthorityCredentialsPath } from './claude-auth-authority.lib.mjs';
import { assertAdmittedClaudeAuth, CLAUDE_AUTH_IDENTITY, selectedClaudeAuthHome } from './claude-canonical-auth.lib.mjs';
import { readCanonicalCodexAuth, selectedCodexAuthHome } from './codex-canonical-auth.lib.mjs';
import { exec } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import { classifyCodexRateLimitWindows } from './codex-rate-limit-windows.lib.mjs';
import { wrapDollarWithGhRetry as _wrapDollarWithGhRetry, execGhWithRetry } from './github-rate-limit.lib.mjs'; // rate-limit marker (#1726): gh API calls flow through $ wrapped by caller. execGhWithRetry adds transient-network retry (#1756).
import { formatLimitResetsAt, formatLimitResetsIn, formatLocalizedCurrentTime, formatLocalizedRelativeTime, formatLocalizedResetTime, localizeCompactDuration, lt, resolveLimitLocale } from './limits-i18n.lib.mjs';
import { formatSubscriptionHeading, formatSubscriptionLines, getCachedClaudeSubscription, getCachedCodexSubscription, getClaudeSubscriptionInfo, getCodexSubscriptionInfo } from './limits-subscription.lib.mjs';
import { getSelectedRouterLimits } from './limits-router.lib.mjs';
import { getClaudeMonthlyPlanUsd, getCodexMonthlyPlanUsd } from './limits-plan-size.lib.mjs';
import { isTemporaryLimitsHttpStatus, limitsFetchErrorCause, temporaryLimitsFailure } from './limits-unavailable.lib.mjs';
export { getProgressBar } from './progress-bar.lib.mjs';
import { getProgressBar } from './progress-bar.lib.mjs';
import { formatTelegramLimitsSection } from './telegram-limits-section.lib.mjs';
import { getTelegramRateLimits } from './telegram-rate-limit.lib.mjs';
import { captureLimitsAuthentication, changedLimitsAuthentication, getCachedUsageLimits, parseRetryAfterMs } from './usage-limits-cache.lib.mjs';
export { parseRetryAfterMs };
export { getCachedClaudeSubscription, getCachedCodexSubscription, getClaudeSubscriptionInfo, getCodexSubscriptionInfo };
// Initialize dayjs plugins
dayjs.extend(utc);

// Import cache TTL configuration
import { cacheTtl } from './config.lib.mjs';
export { DISPLAY_THRESHOLDS } from './queue-config.lib.mjs';
import { DISPLAY_THRESHOLDS, resolveWeeklyQueueThreshold, thresholdToPercent } from './queue-config.lib.mjs';

const execAsync = promisify(exec);
/**
 * Default path to Claude credentials file
 */
export function resolveLimitsCredentialPaths(env = process.env, homeDir = homedir()) {
  const claudeHome = resolveClaudeCredentialDirectory(env, homeDir);
  const selectedAuth = selectedCodexAuthHome(env);
  const defaultCodexHome = join(homeDir, '.codex');
  const codexHome = selectedAuth ? (env.CODEX_HOME ?? defaultCodexHome) : env.CODEX_HOME || defaultCodexHome;
  return { claude: join(claudeHome, '.credentials.json'), codex: join(selectedAuth ?? codexHome, 'auth.json'), codexConfig: join(codexHome, 'config.toml') };
}
export const DEFAULT_CREDENTIALS_PATH = resolveLimitsCredentialPaths().claude;
export const DEFAULT_CODEX_AUTH_PATH = resolveLimitsCredentialPaths().codex;

/**
 * Anthropic OAuth usage API endpoint
 */
const USAGE_API_ENDPOINT = 'https://api.anthropic.com/api/oauth/usage';
const CODEX_USAGE_API_DEFAULT_BASE_URL = 'https://chatgpt.com/backend-api';
export function decodeJwtPayload(token) {
  if (!token || typeof token !== 'string') return null;

  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}
function unixSecondsToIsoDate(seconds) {
  if (seconds === null || seconds === undefined) return null;
  const numeric = Number(seconds);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return new Date(numeric * 1000).toISOString();
}
function mapCodexWindow(window) {
  const resetsAt = unixSecondsToIsoDate(window?.reset_at);
  return {
    percentage: window?.used_percent ?? null,
    resetTime: formatResetTime(resetsAt),
    resetsAt,
    windowSeconds: window?.limit_window_seconds ?? null,
    resetAfterSeconds: window?.reset_after_seconds ?? null,
  };
}

export function mapCodexRateLimitWindows(rateLimit) {
  const { sessionWindow, weeklyWindow } = classifyCodexRateLimitWindows(rateLimit);
  return {
    currentSession: mapCodexWindow(sessionWindow),
    allModels: mapCodexWindow(weeklyWindow),
  };
}

export async function readCodexAuth(authPath = resolveLimitsCredentialPaths().codex, verbose = false) {
  try {
    const canonical = selectedCodexAuthHome();
    if (canonical && authPath !== join(canonical, 'auth.json')) throw new Error('Canonical Codex authentication storage is unavailable or unsafe.');
    const auth = canonical ? await readCanonicalCodexAuth(canonical, { configurationHome: process.env.CODEX_HOME ?? join(homedir(), '.codex'), expectedIdentity: process.env.HIVE_MIND_CODEX_AUTH_IDENTITY }) : JSON.parse(await readFile(authPath, 'utf-8'));
    if (verbose) {
      console.log('[VERBOSE] /limits Codex auth loaded from:', authPath);
    }

    return auth;
  } catch (error) {
    if (verbose) {
      console.error('[VERBOSE] /limits failed to read Codex auth:', error.name);
    }
    return null;
  }
}
export function codexLimitsAuthAdmission(authPath, verbose) {
  const canonical = selectedCodexAuthHome();
  if (!canonical) return undefined;
  return async () => {
    try {
      return selectedCodexAuthHome() === canonical && Boolean(await readCodexAuth(authPath, verbose));
    } catch {
      return false;
    }
  };
}
async function getCodexUsageBaseUrl(configPath = resolveLimitsCredentialPaths().codexConfig, verbose = false) {
  try {
    const content = await readFile(configPath, 'utf-8');
    const match = content.match(/^\s*chatgpt_base_url\s*=\s*["']([^"']+)["']/m);
    if (!match?.[1]) return CODEX_USAGE_API_DEFAULT_BASE_URL;

    const baseUrl = match[1].trim().replace(/\/+$/, '');
    const normalized = baseUrl.endsWith('/backend-api') ? baseUrl : `${baseUrl}/backend-api`;
    if (verbose) {
      console.log('[VERBOSE] /limits Codex base URL loaded from config:', normalized);
    }

    return normalized;
  } catch (error) {
    if (verbose) {
      console.log('[VERBOSE] /limits using default Codex base URL:', CODEX_USAGE_API_DEFAULT_BASE_URL);
      console.log('[VERBOSE] /limits failed to read Codex config:', error.message);
    }
    return CODEX_USAGE_API_DEFAULT_BASE_URL;
  }
}
/**
 * Read Claude credentials from the credentials file
 *
 * @param {string} credentialsPath - Path to credentials file (optional)
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Object|null} Credentials object or null if not found
 */
export async function readCredentials(credentialsPath = resolveLimitsCredentialPaths().claude, verbose = false) {
  try {
    const admitted = process.env[CLAUDE_AUTH_IDENTITY] !== undefined;
    if (admitted && credentialsPath !== join(selectedClaudeAuthHome(), '.credentials.json')) throw new Error('Canonical Claude authentication storage is unavailable or unsafe.');
    const credentials = admitted ? await assertAdmittedClaudeAuth() : JSON.parse(await readFile(credentialsPath, 'utf-8'));
    if (verbose) {
      console.log('[VERBOSE] /limits credentials loaded from:', credentialsPath);
    }

    return credentials;
  } catch (error) {
    if (verbose) {
      console.error('[VERBOSE] /limits failed to read credentials:', error.name);
    }
    return null;
  }
}
export function claudeLimitsAuthAdmission(credentialsPath, verbose) {
  const identity = process.env[CLAUDE_AUTH_IDENTITY];
  if (identity === undefined) return undefined;
  const root = selectedClaudeAuthHome();
  return async () => {
    try {
      return process.env[CLAUDE_AUTH_IDENTITY] === identity && selectedClaudeAuthHome() === root && Boolean(await readCredentials(credentialsPath, verbose));
    } catch {
      return false;
    }
  };
}
/**
 * Format a retry-after value into a user-friendly message.
 * The retry-after header can be either a number of seconds or an HTTP-date.
 * Handles edge cases like 0, missing, or negative values gracefully.
 *
 * @param {string|null} retryAfter - Value of the retry-after header
 * @returns {string} Formatted message part (e.g., " Resets in 2m 30s (Mar 19, 8:00pm UTC)" or " Try again later.")
 * @see https://github.com/link-assistant/hive-mind/issues/1446
 */
export function formatRetryAfterMessage(retryAfter) {
  if (retryAfter === null || retryAfter === undefined) {
    return ' Try again later.';
  }

  // Try to parse as number of seconds first
  const seconds = Number(retryAfter);
  if (!Number.isNaN(seconds) && seconds > 0) {
    // Calculate reset time from now + seconds
    const resetAt = dayjs().add(seconds, 'second').utc();
    const resetTimeStr = resetAt.format('MMM D, h:mma');
    // Format relative time
    const totalMinutes = Math.floor(seconds / 60);
    const remainingSeconds = Math.round(seconds % 60);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;

    let relativeStr;
    if (hours > 0) {
      relativeStr = `${hours}h ${minutes}m`;
    } else if (minutes > 0) {
      relativeStr = remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
    } else {
      relativeStr = `${remainingSeconds}s`;
    }
    return ` Resets in ${relativeStr} (${resetTimeStr} UTC)`;
  }

  // Try to parse as HTTP-date (e.g., "Wed, 21 Oct 2015 07:28:00 GMT")
  const retryDate = dayjs(retryAfter);
  if (retryDate.isValid()) {
    const diffMs = retryDate.diff(dayjs());
    if (diffMs > 0) {
      const totalMinutes = Math.floor(diffMs / (1000 * 60));
      const hours = Math.floor(totalMinutes / 60);
      const minutes = totalMinutes % 60;
      const relativeStr = hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
      const resetTimeStr = retryDate.utc().format('MMM D, h:mma');
      return ` Resets in ${relativeStr} (${resetTimeStr} UTC)`;
    }
  }
  // Fallback for 0, negative, or unparseable values - don't show misleading info
  return ' Try again later.';
}

/**
 * Format an ISO date string to a human-readable reset time using dayjs
 *
 * @param {string} isoDate - ISO date string (e.g., "2025-12-03T17:59:59.626485+00:00")
 * @param {boolean} includeTimezone - Whether to include timezone suffix (default: true)
 * @returns {string} Human-readable reset time (e.g., "Dec 3, 6:59pm UTC")
 */
function formatResetTime(isoDate, includeTimezone = true, options = {}) {
  return formatLocalizedResetTime(isoDate, includeTimezone, options);
}
function formatRelativeTime(isoDate, options = {}) {
  return formatLocalizedRelativeTime(isoDate, options);
}
/**
 * Format current time in UTC using dayjs
 *
 * @returns {string} Current time in UTC (e.g., "Dec 3, 6:45pm UTC")
 */
function formatCurrentTime(options = {}) {
  return formatLocalizedCurrentTime(options);
}

/**
 * Format bytes into human-readable size
 * @param {number} bytes - Size in bytes
 * @returns {string} Formatted size (e.g., "19.3 GB")
 */
function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  const value = bytes / Math.pow(k, i);
  // Use 1 decimal place for GB and above, none for smaller units
  const decimals = i >= 3 ? 1 : 0;
  return `${value.toFixed(decimals)} ${sizes[i]}`;
}
/**
 * @param {number} usedBytes - Used size in bytes
 * @param {number} totalBytes - Total size in bytes
 * @param {Object|string} options - Optional locale options
 * @returns {string} Formatted string (e.g., "2.8/11.7 GB used")
 */
function formatBytesRange(usedBytes, totalBytes, options = {}) {
  const usedLabel = lt('used', {}, options);
  if (totalBytes === 0) return `0/0 B ${usedLabel}`;
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  // Determine unit based on total (larger value)
  const i = Math.floor(Math.log(totalBytes) / Math.log(k));
  const usedValue = usedBytes / Math.pow(k, i);
  const totalValue = totalBytes / Math.pow(k, i);
  // Use 1 decimal place for GB and above, none for smaller units
  const decimals = i >= 3 ? 1 : 0;
  return `${usedValue.toFixed(decimals)}/${totalValue.toFixed(decimals)} ${sizes[i]} ${usedLabel}`;
}

function formatRoundedNumber(value, decimals = 2) {
  return parseFloat(value.toFixed(decimals));
}
function getDisplayCpuCoresUsed(loadAvg5, cpuCount) {
  const boundedLoad = Math.min(Math.max(loadAvg5, 0), cpuCount);
  return formatRoundedNumber(boundedLoad);
}

function hasLimitPercentage(window) {
  return window?.percentage !== null && window?.percentage !== undefined;
}
function getLocalizedResetTime(window, options = {}) {
  if (!window) return null;
  return formatResetTime(window.resetsAt, true, options) || window.resetTime || null;
}

function getLocalizedRelativeReset(window, options = {}, fallbackRelative = null) {
  return formatRelativeTime(window?.resetsAt, options) || localizeCompactDuration(fallbackRelative, options);
}
function formatCodeBlock(content) {
  const text = Array.isArray(content) ? content.join('\n') : String(content ?? '');
  return '```\n' + (text.endsWith('\n') ? text : `${text}\n`) + '```';
}

function formatPlainTitledCodeSection(section) {
  const text = String(section ?? '').trimEnd();
  if (!text) return '';
  if (text.includes('```')) return text;
  const lines = text.split('\n');
  const title = lines.shift();
  const body = lines.join('\n');
  if (!body) return formatCodeBlock(title);
  return `${title}\n\n${formatCodeBlock(body)}`;
}
function formatThresholdProgress(percentage, threshold, locale, displayedPercentage = Math.floor(percentage * 10) / 10) {
  const bar = getProgressBar(percentage, threshold);
  const suffix = percentage >= threshold ? ' ⚠️' : ` ${lt('used', {}, { locale })}`;
  return `${bar} ${displayedPercentage}%${suffix}\n`;
}

function formatLimitWindowSection(label, window, periodHours, threshold, options = {}) {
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

function hasPositivePercentage(value) {
  if (value === null || value === undefined) return false;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0;
}
function hasPositiveCreditBalance(credits) {
  if (!credits) return false;
  if (credits.unlimited) return true;
  const numeric = Number.parseFloat(String(credits.balance ?? '0'));
  return Number.isFinite(numeric) && numeric > 0;
}

/**
 * Get GitHub API rate limits by calling gh api rate_limit
 * Returns rate limit info for core, search, graphql, and other resources
 *
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Object} Object with success boolean, and either rate limit data or error message
 */
export async function getGitHubRateLimits(verbose = false) {
  try {
    // #1756: route through execGhWithRetry for transient 5xx; skip rate-limit retry budget (this is the endpoint we'd consult to know about rate limits).
    const { stdout } = await execGhWithRetry('gh api rate_limit 2>/dev/null', { label: 'gh api rate_limit', maxAttempts: 1 });
    const data = JSON.parse(stdout);
    if (verbose) {
      console.log('[VERBOSE] /limits GitHub rate limit response:', JSON.stringify(data, null, 2));
    }

    // Extract the core rate limit (most important for general API usage)
    const core = data.resources?.core;
    if (!core) {
      return {
        success: false,
        error: 'Could not parse GitHub rate limit response',
      };
    }
    // Calculate remaining percentage
    const usedRatio = core.limit > 0 ? core.used / core.limit : 0;
    const usedPercentage = Math.round(usedRatio * 100);
    const remainingPercentage = 100 - usedPercentage;

    // Format reset time from Unix timestamp
    const resetDate = new Date(core.reset * 1000);
    const resetTimeFormatted = formatResetTime(resetDate.toISOString());
    // Calculate relative time until reset
    const now = new Date();
    const diffMs = resetDate - now;
    let relativeReset = null;
    if (diffMs > 0) {
      const totalMinutes = Math.floor(diffMs / (1000 * 60));
      const hours = Math.floor(totalMinutes / 60);
      const minutes = totalMinutes % 60;
      if (hours > 0) {
        relativeReset = `${hours}h ${minutes}m`;
      } else {
        relativeReset = `${minutes}m`;
      }
    }
    if (verbose) {
      console.log(`[VERBOSE] /limits GitHub API: ${core.remaining}/${core.limit} remaining (${remainingPercentage}% available)`);
    }

    return {
      success: true,
      githubRateLimit: {
        limit: core.limit,
        used: core.used,
        remaining: core.remaining,
        usedRatio,
        usedPercentage,
        remainingPercentage,
        resetTimestamp: core.reset,
        resetTime: resetTimeFormatted,
        relativeReset,
        resetsAt: resetDate.toISOString(),
      },
    };
  } catch (error) {
    if (verbose) {
      console.error('[VERBOSE] /limits GitHub rate limit error:', error);
    }
    return {
      success: false,
      error: `Failed to get GitHub rate limits: ${error.message}`,
    };
  }
}
/**
 * Get CPU load average information
 * Returns 1-minute, 5-minute, and 15-minute load averages
 *
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Object} Object with success boolean, and either CPU load data or error message
 */
export async function getCpuLoadInfo(verbose = false) {
  try {
    let loadAvg1, loadAvg5, loadAvg15, cpuCount;

    if (process.platform === 'win32') {
      // Windows: Get CPU count and approximate load
      const { stdout: cpuStdout } = await execAsync('wmic cpu get NumberOfCores /format:value 2>nul');
      const coresMatch = cpuStdout.match(/NumberOfCores=(\d+)/);
      cpuCount = coresMatch ? parseInt(coresMatch[1]) : 1;
      // Windows doesn't have load average, use current CPU usage as approximation
      const { stdout: loadStdout } = await execAsync('wmic cpu get LoadPercentage /format:value 2>nul');
      const loadMatch = loadStdout.match(/LoadPercentage=(\d+)/);
      const currentLoad = loadMatch ? (parseFloat(loadMatch[1]) / 100) * cpuCount : 0;
      loadAvg1 = loadAvg5 = loadAvg15 = currentLoad;
    } else {
      // Unix-like systems (Linux, macOS)
      const { stdout: loadStdout } = await execAsync('cat /proc/loadavg 2>/dev/null || uptime');
      const numbers = loadStdout.match(/[\d.]+/g);

      if (numbers && numbers.length >= 3) {
        loadAvg1 = parseFloat(numbers[0]);
        loadAvg5 = parseFloat(numbers[1]);
        loadAvg15 = parseFloat(numbers[2]);
      }
      // Get CPU count
      if (process.platform === 'darwin') {
        const { stdout: cpuStdout } = await execAsync('sysctl -n hw.ncpu 2>/dev/null');
        cpuCount = parseInt(cpuStdout.trim()) || 1;
      } else {
        const { stdout: cpuStdout } = await execAsync('nproc 2>/dev/null || grep -c processor /proc/cpuinfo 2>/dev/null');
        cpuCount = parseInt(cpuStdout.trim()) || 1;
      }
    }

    if (isNaN(loadAvg1) || isNaN(cpuCount)) {
      return {
        success: false,
        error: 'Failed to parse CPU load information',
      };
    }
    // Calculate usage percentage based on 5-minute load average vs CPU count
    // Load average of 1.0 per CPU = 100% utilization
    // Using 5m average for consistency with solve queue (see issue #1137)
    const usageRatio = loadAvg5 / cpuCount;
    const usagePercentage = Math.min(100, Math.round(usageRatio * 100));
    const usedCpuCores = getDisplayCpuCoresUsed(loadAvg5, cpuCount);

    if (verbose) {
      console.log(`[VERBOSE] /limits CPU load: ${loadAvg1.toFixed(2)} (1m), ${loadAvg5.toFixed(2)} (5m), ${loadAvg15.toFixed(2)} (15m), ${cpuCount} CPUs, ${usagePercentage}% used`);
    }
    return {
      success: true,
      cpuLoad: {
        loadAvg1,
        loadAvg5,
        loadAvg15,
        cpuCount,
        usageRatio,
        usagePercentage,
        usedCpuCores,
      },
    };
  } catch (error) {
    if (verbose) {
      console.error('[VERBOSE] /limits CPU load error:', error);
    }
    return {
      success: false,
      error: `Failed to get CPU load info: ${error.message}`,
    };
  }
}
/**
 * Get RAM/memory usage information
 * Returns total, used, and available memory with usage percentage
 *
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Object} Object with success boolean, and either memory data or error message
 */
export async function getMemoryInfo(verbose = false) {
  try {
    let totalMB, usedMB, availableMB;

    if (process.platform === 'darwin') {
      // macOS: use vm_stat and sysctl
      const { stdout: memTotal } = await execAsync('sysctl -n hw.memsize 2>/dev/null');
      const totalBytes = parseInt(memTotal.trim());
      totalMB = Math.round(totalBytes / (1024 * 1024));
      const { stdout: vmStat } = await execAsync('vm_stat 2>/dev/null');
      const pageSize = 4096; // Default page size on macOS
      const freeMatch = vmStat.match(/Pages free:\s+(\d+)/);
      const inactiveMatch = vmStat.match(/Pages inactive:\s+(\d+)/);
      const speculativeMatch = vmStat.match(/Pages speculative:\s+(\d+)/);

      const freePages = freeMatch ? parseInt(freeMatch[1]) : 0;
      const inactivePages = inactiveMatch ? parseInt(inactiveMatch[1]) : 0;
      const speculativePages = speculativeMatch ? parseInt(speculativeMatch[1]) : 0;
      // Available = free + inactive + speculative (approximately)
      availableMB = Math.round(((freePages + inactivePages + speculativePages) * pageSize) / (1024 * 1024));
      usedMB = totalMB - availableMB;
    } else if (process.platform === 'win32') {
      // Windows: use wmic
      const { stdout } = await execAsync('wmic OS get FreePhysicalMemory,TotalVisibleMemorySize /format:value 2>nul');
      const freeMatch = stdout.match(/FreePhysicalMemory=(\d+)/);
      const totalMatch = stdout.match(/TotalVisibleMemorySize=(\d+)/);

      if (freeMatch && totalMatch) {
        const freeKB = parseInt(freeMatch[1]);
        const totalKB = parseInt(totalMatch[1]);
        totalMB = Math.round(totalKB / 1024);
        availableMB = Math.round(freeKB / 1024);
        usedMB = totalMB - availableMB;
      }
    } else {
      // Linux: use /proc/meminfo
      const { stdout } = await execAsync("grep -E '^(MemTotal|MemAvailable):' /proc/meminfo 2>/dev/null");
      const totalMatch = stdout.match(/MemTotal:\s+(\d+)/);
      const availableMatch = stdout.match(/MemAvailable:\s+(\d+)/);
      if (totalMatch && availableMatch) {
        const totalKB = parseInt(totalMatch[1]);
        const availableKB = parseInt(availableMatch[1]);
        totalMB = Math.round(totalKB / 1024);
        availableMB = Math.round(availableKB / 1024);
        usedMB = totalMB - availableMB;
      }
    }

    if (isNaN(totalMB) || isNaN(usedMB) || isNaN(availableMB)) {
      return {
        success: false,
        error: 'Failed to parse memory information',
      };
    }
    // Calculate used percentage
    const usedRatio = usedMB / totalMB;
    const usedPercentage = Math.round(usedRatio * 100);

    if (verbose) {
      console.log(`[VERBOSE] /limits memory: ${usedMB}MB used of ${totalMB}MB total (${usedPercentage}% used)`);
    }
    return {
      success: true,
      memory: {
        totalMB,
        usedMB,
        availableMB,
        totalBytes: totalMB * 1024 * 1024,
        usedBytes: usedMB * 1024 * 1024,
        availableBytes: availableMB * 1024 * 1024,
        usedRatio,
        usedPercentage,
        freePercentage: 100 - usedPercentage,
        totalFormatted: formatBytes(totalMB * 1024 * 1024),
        usedFormatted: formatBytes(usedMB * 1024 * 1024),
        availableFormatted: formatBytes(availableMB * 1024 * 1024),
      },
    };
  } catch (error) {
    if (verbose) {
      console.error('[VERBOSE] /limits memory error:', error);
    }
    return {
      success: false,
      error: `Failed to get memory info: ${error.message}`,
    };
  }
}
/**
 * Get disk space information for the current filesystem
 * Returns total, used, available space and usage percentage
 *
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Object} Object with success boolean, and either disk space data or error message
 */
export async function getDiskSpaceInfo(verbose = false) {
  try {
    let totalMB, usedMB, availableMB;

    if (process.platform === 'darwin') {
      // macOS: use df with 1024-byte blocks and parse
      const { stdout } = await execAsync("df -k . 2>/dev/null | tail -1 | awk '{print $2, $3, $4}'");
      const [totalKB, usedKB, availableKB] = stdout.trim().split(/\s+/).map(Number);
      totalMB = Math.round(totalKB / 1024);
      usedMB = Math.round(usedKB / 1024);
      availableMB = Math.round(availableKB / 1024);
    } else if (process.platform === 'win32') {
      // Windows: use PowerShell to get drive info
      const { stdout } = await execAsync('powershell -Command "$drive = (Get-Location).Drive; $info = Get-PSDrive -Name $drive.Name; Write-Output \\"$($info.Used) $($info.Free)\\""');
      const [usedBytes, freeBytes] = stdout.trim().split(/\s+/).map(Number);
      const totalBytes = usedBytes + freeBytes;
      totalMB = Math.round(totalBytes / (1024 * 1024));
      usedMB = Math.round(usedBytes / (1024 * 1024));
      availableMB = Math.round(freeBytes / (1024 * 1024));
    } else {
      // Linux: use df with megabyte blocks
      const { stdout } = await execAsync("df -BM . 2>/dev/null | tail -1 | awk '{print $2, $3, $4}'");
      const parts = stdout
        .trim()
        .split(/\s+/)
        .map(s => parseInt(s.replace('M', '')));
      [totalMB, usedMB, availableMB] = parts;
    }
    if (isNaN(totalMB) || isNaN(usedMB) || isNaN(availableMB)) {
      return {
        success: false,
        error: 'Failed to parse disk space information',
      };
    }

    // Calculate used percentage (rounded to nearest integer)
    const usedRatio = usedMB / totalMB;
    const usedPercentage = Math.round(usedRatio * 100);
    // Free percentage is the inverse
    const freePercentage = 100 - usedPercentage;
    if (verbose) {
      console.log(`[VERBOSE] /limits disk space: ${availableMB}MB free of ${totalMB}MB total (${freePercentage}% free)`);
    }

    return {
      success: true,
      diskSpace: {
        totalMB,
        usedMB,
        availableMB,
        totalBytes: totalMB * 1024 * 1024,
        usedBytes: usedMB * 1024 * 1024,
        availableBytes: availableMB * 1024 * 1024,
        usedRatio,
        usedPercentage,
        freePercentage,
        totalFormatted: formatBytes(totalMB * 1024 * 1024),
        usedFormatted: formatBytes(usedMB * 1024 * 1024),
        availableFormatted: formatBytes(availableMB * 1024 * 1024),
      },
    };
  } catch (error) {
    if (verbose) {
      console.error('[VERBOSE] /limits disk space error:', error);
    }
    return {
      success: false,
      error: `Failed to get disk space info: ${error.message}`,
    };
  }
}
/**
 * Get Claude usage limits by calling the Anthropic OAuth usage API
 * This approach is more reliable than trying to parse CLI output
 * and doesn't require the 'expect' command.
 *
 * Returns usage data for:
 * - Current session (five_hour) usage percentage and reset time
 * - Current week (all models / seven_day) usage percentage and reset date
 * - Current week (Sonnet only / seven_day_sonnet) usage percentage and reset date
 *
 * @param {boolean} verbose - Whether to log verbose output
 * @param {string} credentialsPath - Optional path to credentials file
 * @returns {Object} Object with success boolean, and either usage data or error message
 */
export async function getClaudeUsageLimits(verbose = false, credentialsPath) {
  const routed = await getSelectedRouterLimits('claude', { verbose });
  if (routed) return routed;
  // Issue #3785: the default follows the shared credential authority once established.
  credentialsPath ??= await resolveClaudeAuthorityCredentialsPath();
  try {
    const authenticationUnchanged = await captureLimitsAuthentication(credentialsPath, claudeLimitsAuthAdmission(credentialsPath, verbose));
    // Read credentials
    const credentials = await readCredentials(credentialsPath, verbose);

    if (!credentials) {
      return {
        success: false,
        error: 'Could not read Claude credentials. Make sure Claude is properly installed and authenticated.',
        failureKind: 'auth',
      };
    }
    const accessToken = credentials?.claudeAiOauth?.accessToken;

    if (!accessToken) {
      return {
        success: false,
        error: 'No access token found in Claude credentials. Please use `/solve` or `/hive` commands to trigger re-authentication of Claude.',
        failureKind: 'auth',
      };
    }
    const requestHeaders = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'claude-code/2.0.55',
      Authorization: `Bearer ${accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
    };
    if (verbose) {
      console.log('[VERBOSE] /limits fetching usage from API...');
      console.log(`[VERBOSE] /limits API request: GET ${USAGE_API_ENDPOINT}`);
      console.log('[VERBOSE] /limits API authentication: bearer credential present');
    }

    // Call the Anthropic OAuth usage API
    if (!(await authenticationUnchanged())) return changedLimitsAuthentication();
    const response = await fetch(USAGE_API_ENDPOINT, {
      method: 'GET',
      headers: requestHeaders,
      signal: AbortSignal.timeout(30000),
    });
    // Keep transport diagnostics without recording credentials, cookies or bodies.
    if (verbose) {
      console.log(`[VERBOSE] /limits API HTTP status: ${response.status}`);
    }

    if (!response.ok) {
      await response.body?.cancel();
      if (!(await authenticationUnchanged())) return changedLimitsAuthentication();
      // Check for specific error conditions
      if (response.status === 401) {
        return {
          success: false,
          error: 'Claude authentication expired. Please use `/solve` or `/hive` commands to trigger re-authentication of Claude.',
          failureKind: 'auth',
        };
      }

      // Check for rate limiting (429 Too Many Requests)
      if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after');
        return {
          success: false,
          error: `Claude Usage API access has reached rate limit.${formatRetryAfterMessage(retryAfter)}`,
          failureKind: 'rate_limited',
          retryAfterMs: parseRetryAfterMs(retryAfter),
        };
      }
      // 5xx/408/425: the provider is having trouble, not the account (issue #4053).
      if (isTemporaryLimitsHttpStatus(response.status)) return temporaryLimitsFailure('claude', { status: response.status, statusText: response.statusText });
      return {
        success: false,
        error: `Failed to fetch usage from API: ${response.status} ${response.statusText}`,
        httpStatus: response.status,
      };
    }

    const data = await response.json();
    if (!(await authenticationUnchanged())) return changedLimitsAuthentication();
    if (verbose) {
      console.log('[VERBOSE] /limits Claude usage windows:', JSON.stringify({ session: Boolean(data.five_hour), weekly: Boolean(data.seven_day), sonnet: Boolean(data.seven_day_sonnet) }));
    }

    // Parse the API response
    // API returns:
    // - five_hour: { utilization: number, resets_at: string }
    // - seven_day: { utilization: number, resets_at: string }
    // - seven_day_sonnet: { utilization: number, resets_at: string } (optional)
    const usage = {
      currentSession: {
        percentage: data.five_hour?.utilization ?? null,
        resetTime: formatResetTime(data.five_hour?.resets_at),
        resetsAt: data.five_hour?.resets_at ?? null,
      },
      allModels: {
        percentage: data.seven_day?.utilization ?? null,
        resetTime: formatResetTime(data.seven_day?.resets_at),
        resetsAt: data.seven_day?.resets_at ?? null,
      },
      sonnetOnly: {
        percentage: data.seven_day_sonnet?.utilization ?? null,
        resetTime: formatResetTime(data.seven_day_sonnet?.resets_at),
        resetsAt: data.seven_day_sonnet?.resets_at ?? null,
      },
    };
    const { rateLimitTier: credentialTier, subscriptionType: credentialPlanType } = credentials.claudeAiOauth;
    const subscriptionMonthlyUsd = getClaudeMonthlyPlanUsd({ rateLimitTier: data.rate_limit_tier, planType: data.plan_type, credentialTier, credentialPlanType, hasSessionWindow: data.five_hour != null, weeklyPercentage: usage.allModels.percentage });
    if (verbose) console.log('[VERBOSE] /limits Claude monthly plan size:', subscriptionMonthlyUsd ?? 'unknown');
    return {
      success: true,
      usage,
      subscriptionMonthlyUsd,
    };
  } catch (error) {
    if (verbose) {
      console.error('[VERBOSE] /limits request failed:', error.name);
    }
    // A timeout or network error is temporary; a malformed body (SyntaxError) is not.
    if (error?.name !== 'SyntaxError') return temporaryLimitsFailure('claude', { cause: limitsFetchErrorCause(error) });
    return {
      success: false,
      error: 'Failed to get usage limits. Check connectivity and the provider response format.',
    };
  }
}

/**
 * Get Codex usage limits through the ChatGPT-authenticated usage endpoint.
 * Mirrors the supported upstream Codex account/rate-limits path.
 *
 * Returns usage data for:
 * - Current session (5-hour) usage percentage and reset time
 * - Current week usage percentage and reset date
 * - Additional metered Codex limits when available
 *
 * @param {boolean} verbose - Whether to log verbose output
 * @param {string} authPath - Optional path to Codex auth.json
 * @param {string|null} baseUrl - Optional backend base URL override
 * @returns {Object} Object with success boolean, and either usage data or error message
 */
export async function getCodexUsageLimits(verbose = false, authPath = resolveLimitsCredentialPaths().codex, baseUrl = null) {
  const routed = await getSelectedRouterLimits('codex', { verbose });
  if (routed) return routed;
  try {
    const authenticationUnchanged = await captureLimitsAuthentication(authPath, codexLimitsAuthAdmission(authPath, verbose));
    const auth = await readCodexAuth(authPath, verbose);
    if (!auth) {
      return {
        success: false,
        error: 'Could not read Codex authentication. Make sure Codex is properly installed and authenticated.',
        failureKind: 'auth',
      };
    }

    if (auth.auth_mode && auth.auth_mode !== 'chatgpt') {
      return {
        success: false,
        error: 'Codex rate limits require ChatGPT authentication. API key auth does not expose account usage windows.',
        failureKind: 'auth',
      };
    }
    const accessToken = auth?.tokens?.access_token;
    if (!accessToken) {
      return {
        success: false,
        error: 'No Codex access token found. Please authenticate Codex with your ChatGPT account.',
        failureKind: 'auth',
      };
    }

    // Private task configuration cannot redirect a canonical bearer credential.
    const resolvedBaseUrl = (baseUrl || (selectedCodexAuthHome() ? CODEX_USAGE_API_DEFAULT_BASE_URL : await getCodexUsageBaseUrl(undefined, verbose))).replace(/\/+$/, '');
    const usageEndpoint = `${resolvedBaseUrl}/wham/usage`;
    const planFromToken = token => decodeJwtPayload(token)?.['https://api.openai.com/auth']?.chatgpt_plan_type;
    const accessPlan = planFromToken(accessToken);
    const idPlan = planFromToken(auth.tokens.id_token);
    const requestHeaders = {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': 'hive-mind-codex-limits/1.0',
    };
    if (verbose) {
      console.log('[VERBOSE] /limits fetching Codex usage from API...');
      console.log(`[VERBOSE] /limits Codex API request: GET ${usageEndpoint}`);
      console.log('[VERBOSE] /limits Codex auth mode:', auth.auth_mode || 'unknown');
      console.log('[VERBOSE] /limits Codex API authentication: bearer credential present');
    }

    if (!(await authenticationUnchanged())) return changedLimitsAuthentication();
    const response = await fetch(usageEndpoint, {
      method: 'GET',
      headers: requestHeaders,
      signal: AbortSignal.timeout(30000),
    });
    if (verbose) {
      console.log(`[VERBOSE] /limits Codex API HTTP status: ${response.status}`);
    }

    if (!response.ok) {
      await response.body?.cancel();
      if (!(await authenticationUnchanged())) return changedLimitsAuthentication();
      if (response.status === 401) {
        return {
          success: false,
          error: 'Codex authentication expired. Please re-authenticate Codex with your ChatGPT account.',
          failureKind: 'auth',
        };
      }
      if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after');
        return {
          success: false,
          error: `Codex usage API access has reached rate limit.${formatRetryAfterMessage(retryAfter)}`,
          failureKind: 'rate_limited',
          retryAfterMs: parseRetryAfterMs(retryAfter),
        };
      }

      if (isTemporaryLimitsHttpStatus(response.status)) return temporaryLimitsFailure('codex', { status: response.status, statusText: response.statusText });
      return {
        success: false,
        error: `Failed to fetch Codex usage from API: ${response.status} ${response.statusText}`,
        httpStatus: response.status,
      };
    }
    const data = await response.json();
    if (!(await authenticationUnchanged())) return changedLimitsAuthentication();
    const subscriptionMonthlyUsd = getCodexMonthlyPlanUsd(data?.plan_type, accessPlan, idPlan);

    if (verbose) {
      console.log('[VERBOSE] /limits Codex usage windows:', JSON.stringify({ primary: Boolean(data.rate_limit?.primary_window), secondary: Boolean(data.rate_limit?.secondary_window), additional: Array.isArray(data.additional_rate_limits) ? data.additional_rate_limits.length : 0 }));
      console.log('[VERBOSE] /limits Codex monthly plan size:', subscriptionMonthlyUsd ?? 'unknown');
    }
    const usage = {
      ...mapCodexRateLimitWindows(data?.rate_limit),
      sonnetOnly: {
        percentage: null,
        resetTime: null,
        resetsAt: null,
      },
    };

    const additionalRateLimits = Array.isArray(data?.additional_rate_limits)
      ? data.additional_rate_limits.map(limit => ({
          limitId: limit?.metered_feature || null,
          limitName: limit?.limit_name || limit?.metered_feature || 'additional',
          ...mapCodexRateLimitWindows(limit?.rate_limit),
          allowed: limit?.rate_limit?.allowed ?? null,
          limitReached: limit?.rate_limit?.limit_reached ?? null,
        }))
      : [];
    return {
      success: true,
      usage,
      planType: data?.plan_type || accessPlan || idPlan || null,
      subscriptionMonthlyUsd,
      credits: data?.credits || null,
      additionalRateLimits,
      raw: data,
    };
  } catch (error) {
    if (verbose) {
      console.error('[VERBOSE] /limits Codex request failed:', error.name);
    }
    if (error?.name !== 'SyntaxError') return temporaryLimitsFailure('codex', { cause: limitsFetchErrorCause(error) });
    return {
      success: false,
      error: 'Failed to get Codex usage limits. Check connectivity and the provider response format.',
    };
  }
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

/**
 * Format Claude usage data into a Telegram-friendly message
 * Shows threshold markers in progress bars to indicate where queue behavior changes.
 *
 * @param {Object|null} usage - The usage object from getClaudeUsageLimits, or null if unavailable
 * @param {Object} diskSpace - Optional disk space info from getDiskSpaceInfo
 * @param {Object} githubRateLimit - Optional GitHub rate limit info from getGitHubRateLimits
 * @param {Object} cpuLoad - Optional CPU load info from getCpuLoadInfo
 * @param {Object} memory - Optional memory info from getMemoryInfo
 * @param {string|null} claudeError - Optional error message to show in Claude sections (e.g., auth expired)
 * @param {string[]} extraSections - Optional extra sections to append inside the code block (e.g. queue status)
 * @param {Object|string} options - Locale and optional subscription metadata, including subscriptionMonthlyUsd from the usage result
 * @returns {string} Formatted message wrapped in a single code block
 * @see https://github.com/link-assistant/hive-mind/issues/1242
 */
export function formatUsageMessage(usage, diskSpace = null, githubRateLimit = null, cpuLoad = null, memory = null, claudeError = null, extraSections = [], options = {}) {
  if (!Array.isArray(extraSections) && extraSections && typeof extraSections === 'object') {
    options = extraSections;
    extraSections = [];
  }
  const locale = resolveLimitLocale(options);
  const subscription = options?.subscription || null;
  const sections = [];
  sections.push(`${lt('current_time', {}, { locale })}: ${formatCurrentTime({ locale })}\n`);

  if (cpuLoad) {
    let section = `${lt('cpu', {}, { locale })}\n`;
    const percentage = cpuLoad.usageRatio === undefined ? cpuLoad.usagePercentage : Math.min(100, thresholdToPercent(cpuLoad.usageRatio));
    section += formatThresholdProgress(percentage, DISPLAY_THRESHOLDS.CPU, locale);
    // Linux load average is demand, not bounded CPU time. Keep the cores-used
    // display within CPU capacity and show raw load average only when saturated.
    const usedCpuCores = cpuLoad.usedCpuCores ?? getDisplayCpuCoresUsed(cpuLoad.loadAvg5, cpuLoad.cpuCount);
    let cpuCoresLine = `${formatRoundedNumber(usedCpuCores)}/${cpuLoad.cpuCount} ${lt('cpu_cores_used', {}, { locale })}`;
    if (cpuLoad.loadAvg5 > cpuLoad.cpuCount) {
      cpuCoresLine += ` (${lt('five_min_load_avg', {}, { locale })} ${formatRoundedNumber(cpuLoad.loadAvg5)})`;
    }
    section += `${cpuCoresLine}\n`;
    sections.push(section);
  }
  if (memory) {
    let section = `${lt('ram', {}, { locale })}\n`;
    const percentage = memory.usedRatio === undefined ? memory.usedPercentage : thresholdToPercent(memory.usedRatio);
    section += formatThresholdProgress(percentage, DISPLAY_THRESHOLDS.RAM, locale);
    section += `${formatBytesRange(memory.usedBytes, memory.totalBytes, { locale })}\n`;
    sections.push(section);
  }

  if (diskSpace) {
    let section = `${lt('disk_space', {}, { locale })}\n`;
    const percentage = diskSpace.usedRatio === undefined ? diskSpace.usedPercentage : thresholdToPercent(diskSpace.usedRatio);
    section += formatThresholdProgress(percentage, DISPLAY_THRESHOLDS.DISK, locale);
    section += `${formatBytesRange(diskSpace.usedBytes, diskSpace.totalBytes, { locale })}\n`;
    sections.push(section);
  }
  if (githubRateLimit) {
    let section = `${lt('github_api', {}, { locale })}\n`;
    const percentage = githubRateLimit.usedRatio === undefined ? githubRateLimit.usedPercentage : thresholdToPercent(githubRateLimit.usedRatio);
    section += formatThresholdProgress(percentage, DISPLAY_THRESHOLDS.GITHUB_API, locale);
    section += `${githubRateLimit.used}/${githubRateLimit.limit} ${lt('requests', {}, { locale })}\n`;
    const githubResetTime = getLocalizedResetTime(githubRateLimit, { locale });
    const githubRelativeReset = getLocalizedRelativeReset(githubRateLimit, { locale }, githubRateLimit.relativeReset);
    if (githubRelativeReset && githubResetTime) {
      section += `${formatLimitResetsIn(githubRelativeReset, githubResetTime, { locale })}\n`;
    } else if (githubResetTime) {
      section += `${formatLimitResetsAt(githubResetTime, { locale })}\n`;
    }
    sections.push(section);
  }

  const telegramSection = formatTelegramLimitsSection(options?.telegramRateLimit, { locale });
  if (telegramSection) sections.push(telegramSection);
  const claudeHeading = formatSubscriptionHeading('claude', subscription, { locale }) || (claudeError ? lt('claude_limits', {}, { locale }) : '');
  const useShortClaudeLabels = Boolean(claudeHeading);
  const claudeSections = [];

  // Claude limits section. When there's an error (e.g., auth expired), show it once and skip empty subsections.
  if (claudeError) {
    claudeSections.push(useShortClaudeLabels ? `${claudeError}\n` : `${lt('claude_limits', {}, { locale })}\n${claudeError}\n`);
  } else {
    const hasSonnetOnly = hasLimitPercentage(usage?.sonnetOnly);
    const weeklyThreshold = thresholdToPercent(resolveWeeklyQueueThreshold('claude', options?.subscriptionMonthlyUsd).value);
    if (hasLimitPercentage(usage?.currentSession)) claudeSections.push(formatLimitWindowSection(useShortClaudeLabels ? lt('five_hour_limit_session', {}, { locale }) : lt('claude_5_hour_session', {}, { locale }), usage.currentSession, 5, DISPLAY_THRESHOLDS.CLAUDE_5_HOUR_SESSION, { locale }));
    claudeSections.push(formatLimitWindowSection(useShortClaudeLabels && !hasSonnetOnly ? lt('current_week', {}, { locale }) : lt('current_week_all_models', {}, { locale }), usage?.allModels, 168, weeklyThreshold, { locale }));
    if (hasSonnetOnly || !useShortClaudeLabels) {
      claudeSections.push(formatLimitWindowSection(lt('current_week_sonnet_only', {}, { locale }), usage?.sonnetOnly, 168, weeklyThreshold, { locale }));
    }
    if (!useShortClaudeLabels) {
      const subscriptionLines = formatSubscriptionLines(subscription, { locale });
      if (subscriptionLines) claudeSections.push(subscriptionLines);
    }
  }
  const hasFencedExtraSection = extraSections.some(extra => String(extra ?? '').includes('```'));
  const useSplitLayout = Boolean(claudeHeading) || hasFencedExtraSection;

  if (!useSplitLayout) {
    sections.push(...claudeSections);
    for (const extra of extraSections) {
      sections.push(extra);
    }
    return formatCodeBlock(sections.join('\n'));
  }
  const markdownSections = [];
  markdownSections.push(formatCodeBlock(claudeHeading ? sections.join('\n') : [...sections, ...claudeSections].join('\n')));
  if (claudeHeading) {
    markdownSections.push(claudeHeading);
    markdownSections.push(formatCodeBlock(claudeSections.join('\n')));
  }

  for (const extra of extraSections) {
    const formatted = formatPlainTitledCodeSection(extra);
    if (formatted) markdownSections.push(formatted);
  }
  return markdownSections.join('\n\n');
}

/**
 * Format Codex usage data into a section suitable for appending to /limits output.
 *
 * @param {Object|null} codexLimits - Result object from getCodexUsageLimits, or null
 * @param {string|null} codexError - Optional error message
 * @param {Object|string} options - Optional locale options
 * @returns {string} Formatted section text
 */
export function formatCodexLimitsSection(codexLimits, codexError = null, options = {}) {
  const locale = resolveLimitLocale(options);
  const subscription = options?.subscription || null;
  const usage = codexLimits?.usage || null;
  const additionalRateLimits = codexLimits?.additionalRateLimits || [];
  const credits = codexLimits?.credits || null;
  const planType = subscription?.planType || codexLimits?.planType || null;
  const heading = formatSubscriptionHeading('codex', subscription, { locale, planType }) || lt('codex_limits', {}, { locale });
  const useTitledLayout = Boolean(heading);
  if (codexError) {
    const errorSection = useTitledLayout ? `${codexError}\n` : `${lt('codex_limits', {}, { locale })}\n${codexError}\n`;
    return useTitledLayout ? `${heading}\n\n${formatCodeBlock(errorSection)}` : errorSection;
  }

  let section = useTitledLayout ? '' : `${lt('codex_limits', {}, { locale })}\n`;
  if (planType && !useTitledLayout) {
    section += `${lt('plan', {}, { locale })}: ${planType}\n`;
  }
  const sessionSection = formatLimitWindowSection(useTitledLayout ? lt('five_hour_limit_session', {}, { locale }) : lt('codex_5_hour_session', {}, { locale }), usage?.currentSession, 5, DISPLAY_THRESHOLDS.CODEX_5_HOUR_SESSION, { locale });
  const weeklyThreshold = thresholdToPercent(resolveWeeklyQueueThreshold('codex', codexLimits?.subscriptionMonthlyUsd).value);
  const weeklySection = formatLimitWindowSection(useTitledLayout ? lt('current_week', {}, { locale }) : lt('current_week_all_models', {}, { locale }), usage?.allModels, 168, weeklyThreshold, { locale });

  section += [sessionSection, weeklySection].filter((_, index) => (index === 0 ? hasLimitPercentage(usage?.currentSession) : hasLimitPercentage(usage?.allModels))).join('\n');
  const visibleAdditionalRateLimits = additionalRateLimits.filter(limit => hasPositivePercentage(limit.allModels?.percentage));
  if (visibleAdditionalRateLimits.length > 0) {
    section += `\n${lt('additional_codex_limits', {}, { locale })}\n`;
    for (const limit of visibleAdditionalRateLimits) {
      const sessionPct = limit.currentSession?.percentage;
      const weeklyPct = limit.allModels?.percentage;
      const windowTexts = [];
      if (sessionPct !== null && sessionPct !== undefined) windowTexts.push(`${lt('session', {}, { locale })} ${Math.floor(sessionPct)}%`);
      if (weeklyPct !== null && weeklyPct !== undefined) windowTexts.push(`${lt('week', {}, { locale })} ${Math.floor(weeklyPct)}%`);
      section += `${limit.limitName}: ${windowTexts.join(', ')}\n`;
    }
  }
  if (hasPositiveCreditBalance(credits)) {
    const creditSummary = credits.unlimited ? lt('unlimited', {}, { locale }) : `${credits.balance ?? '0'} ${lt('balance', {}, { locale })}`;
    section += `\n${lt('codex_credits', {}, { locale })}\n${creditSummary}\n`;
  }

  if (!useTitledLayout) {
    const subscriptionLines = formatSubscriptionLines(subscription, { locale });
    if (subscriptionLines) section += subscriptionLines;
  }
  return useTitledLayout ? `${heading}\n\n${formatCodeBlock(section)}` : section;
}

// ============================================================================
// Caching Layer
// ============================================================================
/**
 * Cache TTL constants (in milliseconds)
 * Values are loaded from config.lib.mjs which supports environment variable overrides.
 *
 * IMPORTANT: The Claude Usage API has stricter rate limiting than regular APIs.
 * Calling it too frequently may return null values or a 429 "Resets in Xm Xs" error.
 * Default raised from 10 → 13 minutes in issue #1798 (the previous 10-minute TTL still
 * occasionally tripped a ~3-minute rate-limit window).
 * See: https://github.com/link-assistant/hive-mind/issues/1074
 * See: https://github.com/link-assistant/hive-mind/issues/1798
 *
 * Configurable via environment variables:
 * - HIVE_MIND_API_CACHE_TTL_MS: General API cache TTL (default: 180000 = 3 minutes)
 * - HIVE_MIND_USAGE_API_CACHE_TTL_MS: Claude Usage API cache TTL (default: 780000 = 13 minutes)
 * - HIVE_MIND_SYSTEM_CACHE_TTL_MS: System metrics cache TTL (default: 60000 = 1 minute, capped at 1 minute)
 */
export const CACHE_TTL = {
  API: cacheTtl.api, // 3 minutes for regular API calls (GitHub)
  USAGE_API: cacheTtl.usageApi, // 13 minutes for Claude Usage API (rate limited)
  SYSTEM: cacheTtl.system, // max 1 minute for system metrics (RAM, CPU, disk)
};

/**
 * Generic cache class with configurable TTL
 */
class LimitCache {
  constructor(defaultTtlMs = CACHE_TTL.API) {
    this.defaultTtlMs = defaultTtlMs;
    this.cache = new Map();
  }
  get(key, ttlMs) {
    const entry = this.cache.get(key);
    if (!entry) return null;
    const effectiveTtl = ttlMs ?? entry.ttlMs ?? this.defaultTtlMs;
    if (Date.now() - entry.timestamp > effectiveTtl) {
      this.cache.delete(key);
      return null;
    }
    return entry.value;
  }

  set(key, value, ttlMs) {
    this.cache.set(key, { value, timestamp: Date.now(), ttlMs: ttlMs ?? this.defaultTtlMs });
  }
  delete(key) {
    this.cache.delete(key);
  }
  clear() {
    this.cache.clear();
  }

  getStats() {
    const now = Date.now();
    let validEntries = 0;
    let expiredEntries = 0;
    for (const [, entry] of this.cache) {
      const effectiveTtl = entry.ttlMs ?? this.defaultTtlMs;
      if (now - entry.timestamp > effectiveTtl) {
        expiredEntries++;
      } else {
        validEntries++;
      }
    }
    return { validEntries, expiredEntries, totalEntries: this.cache.size };
  }
}
let globalCache = null;
export function getLimitCache() {
  if (!globalCache) globalCache = new LimitCache();
  return globalCache;
}

export function resetLimitCache() {
  if (globalCache) {
    globalCache.clear();
    globalCache = null;
  }
}
// See: https://github.com/link-assistant/hive-mind/issues/1074, #1446, #1798, #2571
export async function getCachedClaudeLimits(verbose = false, { credentialsPath, fetchLimits } = {}) {
  const routed = await getSelectedRouterLimits('claude', { verbose });
  if (routed) return routed;
  credentialsPath ??= await resolveClaudeAuthorityCredentialsPath();
  fetchLimits ??= () => getClaudeUsageLimits(verbose, credentialsPath);
  return getCachedUsageLimits({ key: 'claude', fetchLimits, credentialsPath, verbose, cache: getLimitCache(), ttlMs: CACHE_TTL.USAGE_API, validateCredentials: claudeLimitsAuthAdmission(credentialsPath, verbose) });
}

export async function getCachedCodexLimits(verbose = false, { authPath = resolveLimitsCredentialPaths().codex, fetchLimits = () => getCodexUsageLimits(verbose, authPath) } = {}) {
  const routed = await getSelectedRouterLimits('codex', { verbose });
  if (routed) return routed;
  return getCachedUsageLimits({ key: 'codex', fetchLimits, credentialsPath: authPath, verbose, cache: getLimitCache(), ttlMs: CACHE_TTL.USAGE_API, validateCredentials: codexLimitsAuthAdmission(authPath, verbose) });
}
export async function getCachedGitHubLimits(verbose = false) {
  const cache = getLimitCache();
  const cached = cache.get('github', CACHE_TTL.API);
  if (cached) {
    if (verbose) console.log('[VERBOSE] /limits-cache: Using cached GitHub limits');
    return cached;
  }
  const result = await getGitHubRateLimits(verbose);
  if (result.success) cache.set('github', result, CACHE_TTL.API);
  return result;
}

export async function getCachedMemoryInfo(verbose = false) {
  const cache = getLimitCache();
  const cached = cache.get('memory', CACHE_TTL.SYSTEM);
  if (cached) {
    if (verbose) console.log('[VERBOSE] /limits-cache: Using cached memory info');
    return cached;
  }
  const result = await getMemoryInfo(verbose);
  if (result.success) cache.set('memory', result, CACHE_TTL.SYSTEM);
  return result;
}
export async function getCachedCpuInfo(verbose = false) {
  const cache = getLimitCache();
  const cached = cache.get('cpu', CACHE_TTL.SYSTEM);
  if (cached) {
    if (verbose) console.log('[VERBOSE] /limits-cache: Using cached CPU info');
    return cached;
  }
  const result = await getCpuLoadInfo(verbose);
  if (result.success) cache.set('cpu', result, CACHE_TTL.SYSTEM);
  return result;
}

export async function getCachedDiskInfo(verbose = false) {
  const cache = getLimitCache();
  const cached = cache.get('disk', CACHE_TTL.SYSTEM);
  if (cached) {
    if (verbose) console.log('[VERBOSE] /limits-cache: Using cached disk info');
    return cached;
  }
  const result = await getDiskSpaceInfo(verbose);
  if (result.success) cache.set('disk', result, CACHE_TTL.SYSTEM);
  return result;
}
export async function getAllCachedLimits(verbose = false) {
  const [claude, codex, github, memory, cpu, disk, claudeSubscription, codexSubscription, telegram] = await Promise.all([getCachedClaudeLimits(verbose), getCachedCodexLimits(verbose), getCachedGitHubLimits(verbose), getCachedMemoryInfo(verbose), getCachedCpuInfo(verbose), getCachedDiskInfo(verbose), getCachedClaudeSubscription(verbose), getCachedCodexSubscription(verbose), getTelegramRateLimits(verbose)]);
  return { claude, codex, github, memory, cpu, disk, claudeSubscription, codexSubscription, telegram };
}
export default {
  // Raw functions (no caching)
  getClaudeUsageLimits,
  getCodexUsageLimits,
  getClaudeSubscriptionInfo,
  getCodexSubscriptionInfo,
  getCpuLoadInfo,
  getMemoryInfo,
  getDiskSpaceInfo,
  getGitHubRateLimits,
  getProgressBar,
  calculateTimePassedPercentage,
  formatUsageMessage,
  formatCodexLimitsSection,
  formatRetryAfterMessage,
  // Threshold constants for progress bar visualization
  DISPLAY_THRESHOLDS,
  // Cache management
  CACHE_TTL,
  getLimitCache,
  resetLimitCache,
  // Cached functions
  getCachedClaudeLimits,
  getCachedCodexLimits,
  getCachedClaudeSubscription,
  getCachedCodexSubscription,
  getCachedGitHubLimits,
  getCachedMemoryInfo,
  getCachedCpuInfo,
  getCachedDiskInfo,
  getAllCachedLimits,
};
