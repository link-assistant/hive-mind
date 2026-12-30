#!/usr/bin/env node
import { fetchJsonWithRetry } from '../network/retry.mjs';
/**
 * Claude usage limits library
 * Provides functions to fetch and parse Claude usage limits via OAuth API
 */

import { resolveClaudeCredentialDirectory } from '../agents/claude/paths.mjs';
import { readClaudeCredentialRecord, resolveClaudeAuthorityCredentialsPath, unavailableClaudeStorage } from '../agents/claude/auth/authority.mjs';
import { assertAdmittedClaudeAuth, CLAUDE_AUTH_IDENTITY, selectedClaudeAuthHome } from '../agents/claude/canonical-auth.mjs';
import { operatorAuthDirectory, readCanonicalCodexAuth, readOperatorCodexAuth, resolveCodexLimitsAuthPath, unavailableCodexStorage, selectedCodexAuthHome } from '../agents/codex/canonical-auth.mjs';
import { selectedDisk, selectedMetric } from '../resources/resource-scope.mjs';
import { retryStorageRead } from '../agents/codex/operator-storage.mjs';
import { constants } from 'node:fs';
import { readFile, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import { classifyCodexRateLimitWindows } from '../agents/codex/rate-limit-windows.mjs';
import { queryRateLimit } from '../github/rate-limit.mjs'; // rate-limit marker (#1726): gh API calls flow through $ wrapped by caller. execGhWithRetry adds transient-network retry (#1756).
import { formatLimitResetsAt, formatLimitResetsIn, formatLocalizedCurrentTime, formatLocalizedResetTime, lt, resolveLimitLocale } from './i18n.mjs';
import { formatSubscriptionHeading, formatSubscriptionLines, getCachedClaudeSubscription, getCachedCodexSubscription, getClaudeSubscriptionInfo, getCodexSubscriptionInfo } from './subscription.mjs';
import { getSelectedRouterLimits } from './router.mjs';
import { getAntigravityLimits } from './antigravity.mjs';
import { getClaudeMonthlyPlanUsd, getCodexMonthlyPlanUsd } from './plan-size.mjs';
import { limitsPayloadFailure, isTemporaryLimitsHttpStatus, limitsFetchErrorCause, temporaryLimitsFailure } from './unavailable.mjs';
import { getDisplayableCodexMeters, hasPositiveCreditBalance, hasPrimaryCodexLimits } from './visibility.mjs';
import { calculateTimePassedPercentage, formatLimitWindowSection, formatThresholdProgress, getLocalizedRelativeReset, getLocalizedResetTime, hasLimitPercentage } from './window-format.mjs';
export { getProgressBar } from '../logging/progress-bar.mjs';
import { getProgressBar } from '../logging/progress-bar.mjs';
import { formatTelegramLimitsSection } from '../telegram/limits-section.mjs';
import { getTelegramRateLimits } from '../telegram/rate-limit.mjs';
import { recordSample, selectAuthority } from './sample-health.mjs';
import { captureLimitsAuthentication, changedLimitsAuthentication, getCachedUsageLimits, parseRetryAfterMs } from './usage-limits-cache.mjs';
export { calculateTimePassedPercentage, parseRetryAfterMs };
export { hasDisplayableCodexLimits } from './visibility.mjs';
export { getCachedClaudeSubscription, getCachedCodexSubscription, getClaudeSubscriptionInfo, getCodexSubscriptionInfo };
// Initialize dayjs plugins
dayjs.extend(utc);

// Import cache TTL configuration
import { cacheTtl, systemLimits } from '../config/config.mjs';
export { DISPLAY_THRESHOLDS } from '../queue/config.mjs';
import { QUEUE_CONFIG, DISPLAY_THRESHOLDS, resolveWeeklyQueueThreshold, thresholdToPercent } from '../queue/config.mjs';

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

// Standalone installations can have a regular operator file before the
// first worker launch. Never follow a link swapped in after resolution.
async function readLocalCodexFile(file) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error('Unsafe Codex storage');
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await fd.read(buffer);
    if (bytesRead !== stat.size) throw Object.assign(new Error('Storage changed'), { code: 'ESTALE' });
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await fd.close();
  }
}

export async function readCodexAuth(authPath = resolveLimitsCredentialPaths().codex, verbose = false, strict = false) {
  try {
    authPath = await resolveCodexLimitsAuthPath(authPath);
    const canonical = selectedCodexAuthHome();
    if (canonical && authPath !== join(canonical, 'auth.json')) throw new Error('Canonical Codex authentication storage is unavailable or unsafe.');
    if (!canonical && process.env.HIVE_MIND_PARENT_SESSION_ID && authPath === join(homedir(), '.codex', '.hive-mind-auth', 'auth.json')) {
      const root = join(homedir(), '.codex', '.hive-mind-auth');
      return await readCanonicalCodexAuth(root, { configurationHome: root });
    }
    if (!canonical && authPath === join(operatorAuthDirectory(), 'auth.json')) return await readOperatorCodexAuth();
    const auth = canonical ? await readCanonicalCodexAuth(canonical, { configurationHome: process.env.CODEX_HOME ?? join(homedir(), '.codex'), expectedIdentity: process.env.HIVE_MIND_CODEX_AUTH_IDENTITY }) : await retryStorageRead(() => readLocalCodexFile(authPath));
    if (verbose) {
      console.log('[VERBOSE] /limits Codex auth loaded from', canonical ? 'canonical' : 'default');
    }

    return auth;
  } catch (error) {
    if (verbose) {
      console.error('[VERBOSE] /limits failed to read Codex auth:', error.name);
    }
    if (strict) throw error;
    return null;
  }
}
export function codexLimitsAuthAdmission(authPath, verbose) {
  const canonical = selectedCodexAuthHome();
  if (!canonical && authPath !== join(operatorAuthDirectory(), 'auth.json')) return undefined;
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
    const credentials = admitted ? await assertAdmittedClaudeAuth() : await readClaudeCredentialRecord(credentialsPath);
    if (credentials && verbose) {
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
  const sizes = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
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
  const sizes = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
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
// Match queue reasons without rounding across the admission threshold or up to full.
function resourceProgress(percentage, threshold, locale) {
  const rounded = Math.round(percentage * 10) / 10;
  const crossesThreshold = rounded >= threshold !== percentage >= threshold;
  const display = crossesThreshold || (rounded === 100 && percentage < 100) ? Math.floor(percentage * 10) / 10 : rounded;
  return formatThresholdProgress(percentage, threshold, locale, display);
}

function resourceHeading(label, metric) {
  const scope = metric.scope ? ' (' + metric.scope + ')' : '';
  return label + scope + '\n' + (metric.warning ? '⚠️ ' + metric.warning + '\n' : '');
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
    const { stdout } = await queryRateLimit();
    const data = JSON.parse(stdout);
    const core = data?.resources?.core;
    const count = value => Number.isSafeInteger(value) && value >= 0;
    if (data?.message || data?.error || data?.errors?.length || !core || ![core.limit, core.remaining, core.used, core.reset].every(count) || core.remaining > core.limit || !Number.isFinite(new Date(core.reset * 1000).valueOf())) {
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
      console.error('[VERBOSE] /limits GitHub rate limit error:', error.code || error.name);
    }
    return {
      success: false,
      error: error.name === 'TimeoutError' ? 'GitHub quota lookup timed out' : 'Could not read GitHub quota. Check gh authentication and connectivity.',
    };
  }
}
function withUnits(metric) {
  for (const name of ['total', 'used', 'available', 'reserved']) {
    const bytes = metric[name + 'Bytes'];
    if (Number.isFinite(bytes)) {
      metric[name + 'MB'] = bytes / 2 ** 20;
      metric[name + 'Formatted'] = formatBytes(bytes);
    }
  }
  return metric;
}

async function resource(key, field, verbose) {
  try {
    const metric = key === 'disk' ? await selectedDisk(verbose) : await selectedMetric(key, verbose);
    return { success: metric.scope !== 'unavailable', [field]: withUnits(metric) };
  } catch (error) {
    if (verbose) console.error('[resources]', key, error.code || error.name);
    return { success: false, error: 'Resource probe unavailable', [field]: { scope: 'unavailable', warning: 'Resource probe unavailable' } };
  }
}
export function getCpuLoadInfo(verbose = false) {
  return resource('cpu', 'cpuLoad', verbose);
}
export function getMemoryInfo(verbose = false) {
  return resource('memory', 'memory', verbose);
}
export function getDiskSpaceInfo(verbose = false) {
  return resource('disk', 'diskSpace', verbose);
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
  try {
    credentialsPath ??= await resolveClaudeAuthorityCredentialsPath();
  } catch (error) {
    return unavailableClaudeStorage(error);
  }
  let checkAuthentication;
  let authExpiresAt = null;
  let readingResponse = false;
  try {
    const authenticationUnchanged = await captureLimitsAuthentication(credentialsPath, claudeLimitsAuthAdmission(credentialsPath, verbose));
    // Read credentials
    const credentials = await readCredentials(credentialsPath, verbose);

    if (!credentials) {
      return {
        success: false,
        error: 'Could not read Claude credentials. Quota unknown.',
        storage: true,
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
    const expiresAt = credentials.claudeAiOauth.expiresAt;
    authExpiresAt = Number.isFinite(expiresAt) ? expiresAt : null;
    checkAuthentication = async () => (await authenticationUnchanged()) && (authExpiresAt === null || Date.now() < authExpiresAt);
    const expiredAuthentication = { success: false, error: 'Claude authentication expired. Please use `/solve` or `/hive` commands to trigger re-authentication of Claude.', failureKind: 'auth' };
    if (authExpiresAt !== null && Date.now() >= authExpiresAt) return expiredAuthentication;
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
    if (!(await checkAuthentication())) return changedLimitsAuthentication();
    readingResponse = true;
    const { response, data } = await fetchJsonWithRetry(
      USAGE_API_ENDPOINT,
      {
        method: 'GET',
        headers: requestHeaders,
        signal: AbortSignal.timeout(30000),
      },
      // The lookup journal owns prolonged outages. A single interactive
      // probe must release capacity even if every request times out.
      { maxAttempts: 3, retryRateLimit: false, canRetry: checkAuthentication }
    );
    // Keep transport diagnostics without recording credentials, cookies or bodies.
    if (verbose) {
      console.log(`[VERBOSE] /limits API HTTP status: ${response.status}`);
    }

    if (!response.ok) {
      await response.body?.cancel();
      if (!(await checkAuthentication())) return changedLimitsAuthentication();
      // Check for specific error conditions
      if (response.status === 401) {
        return { success: false, error: 'Claude Usage API rejected the credentials (HTTP 401). Check the credentials and re-authenticate if needed.', failureKind: 'auth', httpStatus: 401 };
      }

      // Check for rate limiting (429 Too Many Requests)
      if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after');
        return {
          success: false,
          error: `Claude Usage API access has reached rate limit.${formatRetryAfterMessage(retryAfter)}`,
          failureKind: 'rate_limited',
          authenticated: true,
          authExpiresAt,
          retryAfterMs: parseRetryAfterMs(retryAfter),
        };
      }
      // 5xx/408/425: temporary request failure (issue #4053).
      if (isTemporaryLimitsHttpStatus(response.status)) return { ...temporaryLimitsFailure('claude', { status: response.status, statusText: response.statusText }), authenticated: true, authExpiresAt };
      return {
        success: false,
        error: `Failed to fetch usage from API: ${response.status} ${response.statusText}`,
        httpStatus: response.status,
      };
    }

    readingResponse = false;
    if (!(await checkAuthentication())) return changedLimitsAuthentication();
    const rejected = limitsPayloadFailure(data, 'claude', authExpiresAt);
    if (rejected) return rejected;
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
      authExpiresAt,
    };
  } catch (error) {
    if (verbose) {
      console.error('[VERBOSE] /limits request failed:', error.name);
    }
    // A timeout or network error is temporary; a malformed body (SyntaxError) is not.
    if (readingResponse && error?.name !== 'SyntaxError') {
      if (!(await checkAuthentication())) return changedLimitsAuthentication();
      return { ...temporaryLimitsFailure('claude', { cause: limitsFetchErrorCause(error) }), authenticated: true, authExpiresAt };
    }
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
export async function getCodexUsageLimits(verbose = false, authPath = resolveLimitsCredentialPaths().codex, baseUrl = null, signal = null) {
  const routed = await getSelectedRouterLimits('codex', { verbose });
  if (routed) return routed;
  let checkAuthentication;
  let authExpiresAt = null;
  let readingResponse = false;
  try {
    authPath = await resolveCodexLimitsAuthPath(authPath);
    const authenticationUnchanged = await captureLimitsAuthentication(authPath, codexLimitsAuthAdmission(authPath, verbose));
    let auth;
    try {
      auth = await readCodexAuth(authPath, verbose, true);
    } catch (error) {
      return { ...unavailableCodexStorage(error), failureKind: 'auth', storage: true };
    }
    if (!auth) {
      return {
        success: false,
        error: 'Could not read Codex authentication. Quota unknown.',
        storage: true,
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
    const accessClaims = decodeJwtPayload(accessToken);
    authExpiresAt = Number.isFinite(accessClaims?.exp) ? accessClaims.exp * 1000 : null;
    checkAuthentication = async () => (await authenticationUnchanged()) && (authExpiresAt === null || Date.now() < authExpiresAt);
    const expiredAuthentication = { success: false, error: 'Codex authentication expired. Please re-authenticate Codex with your ChatGPT account.', failureKind: 'auth' };
    if (authExpiresAt !== null && Date.now() >= authExpiresAt) return expiredAuthentication;

    // Private task configuration cannot redirect a canonical bearer credential.
    const resolvedBaseUrl = (baseUrl || (selectedCodexAuthHome() ? CODEX_USAGE_API_DEFAULT_BASE_URL : await getCodexUsageBaseUrl(undefined, verbose))).replace(/\/+$/, '');
    const usageEndpoint = `${resolvedBaseUrl}/wham/usage`;
    const planFromToken = token => decodeJwtPayload(token)?.['https://api.openai.com/auth']?.chatgpt_plan_type;
    const accessPlan = accessClaims?.['https://api.openai.com/auth']?.chatgpt_plan_type;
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

    if (!(await checkAuthentication())) return changedLimitsAuthentication();
    readingResponse = true;
    const { response, data } = await fetchJsonWithRetry(
      usageEndpoint,
      {
        method: 'GET',
        headers: requestHeaders,
        signal: signal || AbortSignal.timeout(30000),
      },
      // The lookup journal owns prolonged outages. A single interactive
      // probe must release capacity even if every request times out.
      { maxAttempts: 3, retryRateLimit: false, canRetry: checkAuthentication }
    );
    if (verbose) {
      console.log(`[VERBOSE] /limits Codex API HTTP status: ${response.status}`);
    }

    if (!response.ok) {
      await response.body?.cancel();
      if (!(await checkAuthentication())) return changedLimitsAuthentication();
      if (response.status === 401) {
        return { success: false, error: 'Codex usage API rejected the credentials (HTTP 401). Check the credentials and re-authenticate if needed.', failureKind: 'auth', httpStatus: 401 };
      }
      if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after');
        return {
          success: false,
          error: `Codex usage API access has reached rate limit.${formatRetryAfterMessage(retryAfter)}`,
          failureKind: 'rate_limited',
          authenticated: true,
          authExpiresAt,
          retryAfterMs: parseRetryAfterMs(retryAfter),
        };
      }

      if (isTemporaryLimitsHttpStatus(response.status)) return { ...temporaryLimitsFailure('codex', { status: response.status, statusText: response.statusText }), authenticated: true, authExpiresAt };
      return {
        success: false,
        error: `Failed to fetch Codex usage from API: ${response.status} ${response.statusText}`,
        httpStatus: response.status,
      };
    }
    readingResponse = false;
    if (!(await checkAuthentication())) return changedLimitsAuthentication();
    const rejected = limitsPayloadFailure(data, 'codex', authExpiresAt);
    if (rejected) return rejected;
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
      authExpiresAt,
      credits: data?.credits || null,
      additionalRateLimits,
      raw: data,
    };
  } catch (error) {
    if (verbose) {
      console.error('[VERBOSE] /limits Codex request failed:', error.name);
    }
    if (readingResponse && error?.name !== 'SyntaxError') {
      if (!(await checkAuthentication())) return changedLimitsAuthentication();
      return { ...temporaryLimitsFailure('codex', { cause: limitsFetchErrorCause(error) }), authenticated: true, authExpiresAt };
    }
    return {
      success: false,
      error: 'Failed to get Codex usage limits. Check connectivity and the provider response format.',
    };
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
  const compact = options.compact;
  const heading = (name, metric) => (compact ? lt(name, {}, { locale }) + '\n' : resourceHeading(lt(name, {}, { locale }), metric));
  function warning(metric) {
    if (!compact) return '';
    if (metric?.scope === 'unavailable' || !metric) return '⚠️ ' + (metric?.warning || lt('unmeasured', {}, { locale })) + '\n';
    const fallback = metric.scope && metric.scope !== 'host' ? metric.scope : '';
    const note = [fallback, metric.warning].filter(Boolean).join(' · ');
    return note ? '⚠️ ' + note + '\n' : '';
  }
  if (compact && !options.toolOnly) {
    cpuLoad ??= { scope: 'unavailable' };
    memory ??= { scope: 'unavailable' };
    diskSpace ??= { scope: 'unavailable' };
  }
  if (!options.toolOnly && !compact) sections.push(`${lt('current_time', {}, { locale })}: ${formatCurrentTime({ locale })}\n`);

  if (cpuLoad?.scope === 'unavailable') sections.push(heading('cpu', cpuLoad) + warning(cpuLoad));
  else if (cpuLoad) {
    let section = heading('cpu', cpuLoad);
    const percentage = cpuLoad.usageRatio === undefined ? cpuLoad.usagePercentage : Math.min(100, thresholdToPercent(cpuLoad.usageRatio));
    section += resourceProgress(percentage, DISPLAY_THRESHOLDS.CPU, locale);
    const usedCpuCores = cpuLoad.usedCpuCores ?? (percentage * cpuLoad.cpuCount) / 100;
    let cpuCoresLine = `${formatRoundedNumber(usedCpuCores)}/${cpuLoad.cpuCount} ${lt('cpu_cores_used', {}, { locale })}`;
    if (!compact && Number.isFinite(cpuLoad.loadAvg5)) {
      cpuCoresLine += ` (${lt('five_min_load_avg', {}, { locale })} ${formatRoundedNumber(cpuLoad.loadAvg5)})`;
    }
    section += `${cpuCoresLine}\n`;
    if (!compact && Number.isFinite(cpuLoad.psi60)) section += `CPU PSI (60s) ${cpuLoad.psi60}%\n`;
    else if (!compact && Number.isFinite(cpuLoad.psi)) section += `CPU PSI (10s) ${cpuLoad.psi}%\n`;
    if (!compact && cpuLoad.scope === 'docker') section += 'CPU time from cgroup, load avg from VM/namespace\n';
    sections.push(section + warning(cpuLoad));
  }
  if (memory?.scope === 'unavailable') sections.push(heading('ram', memory) + warning(memory));
  else if (memory) {
    let section = heading('ram', memory);
    const percentage = memory.usedRatio === undefined ? memory.usedPercentage : thresholdToPercent(memory.usedRatio);
    section += resourceProgress(percentage, DISPLAY_THRESHOLDS.RAM, locale);
    section += `${formatBytesRange(memory.usedBytes, memory.totalBytes, { locale })}\n`;
    if (!compact && memory.scope === 'docker') section += memory.source + '\n';
    sections.push(section + warning(memory));
  }

  if (diskSpace?.scope === 'unavailable') {
    let unavailable = heading('disk_space', diskSpace);
    if (Number.isFinite(diskSpace.availableBytes)) {
      unavailable += diskSpace.freeScope + ' · ' + formatBytes(diskSpace.availableBytes) + ' available\n';
      if (diskSpace.availableBytes < systemLimits.minDiskSpaceMb * 2 ** 20) unavailable += `⚠️ Disk below ${systemLimits.minDiskSpaceMb} MiB minimum, blocking all tasks\n`;
    }
    sections.push(unavailable + warning(diskSpace));
  } else if (diskSpace) {
    let section = heading('disk_space', diskSpace);
    const percentage = diskSpace.usedRatio === undefined ? diskSpace.usedPercentage : thresholdToPercent(diskSpace.usedRatio);
    section += resourceProgress(percentage, DISPLAY_THRESHOLDS.DISK, locale);
    section += `${formatBytesRange(diskSpace.usedBytes, diskSpace.totalBytes, { locale })}\n`;
    if (!compact && diskSpace.mode) {
      const gib = bytes => (bytes / 2 ** 30).toFixed(1) + ' GiB';
      section += `${diskSpace.mode} · ${gib(diskSpace.availableBytes)} available (${diskSpace.freeScope || 'host'}, ${diskSpace.freePercentage.toFixed(1)}%) · ${gib(diskSpace.reservedBytes)} reserved\n`;
      if (diskSpace.components)
        section +=
          Object.entries(diskSpace.components)
            .map(([name, value]) => name + ' ' + formatBytes(value))
            .join(', ') + '\n';
      if (diskSpace.availableBytes < systemLimits.minDiskSpaceMb * 2 ** 20) section += `⚠️ Disk below ${systemLimits.minDiskSpaceMb} MiB minimum, blocking all tasks\n`;
      else if (QUEUE_CONFIG.thresholds.disk.strategy === 'dequeue-one-at-a-time') section += 'Disk pressure policy · one task at a time\n';
    }
    if (compact && diskSpace.availableBytes < systemLimits.minDiskSpaceMb * 2 ** 20) section += `⚠️ Disk below ${systemLimits.minDiskSpaceMb} MiB minimum, blocking all tasks\n`;
    for (const store of diskSpace.stores || []) {
      if (store.scope === diskSpace.scope) continue;
      if (!compact) section += store.freeScope + ' · ' + formatBytes(store.availableBytes) + ' available\n';
      if (store.availableBytes < systemLimits.minDiskSpaceMb * 2 ** 20) section += '⚠️ ' + store.freeScope + ' below ' + systemLimits.minDiskSpaceMb + ' MiB minimum, blocking all tasks\n';
    }
    sections.push(section + warning(diskSpace));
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

  const telegramSection = formatTelegramLimitsSection(options?.telegramRateLimit, { locale, compact });
  if (telegramSection) sections.push(telegramSection);
  const claudeHeading = formatSubscriptionHeading('claude', subscription, { locale }) || (claudeError ? lt('claude_limits', {}, { locale }) : '');
  const useShortClaudeLabels = Boolean(claudeHeading);
  const claudeSections = [];

  // Claude limits section. When there's an error (e.g., auth expired), show it once and skip empty subsections.
  if (claudeError) {
    claudeSections.push(useShortClaudeLabels ? `${claudeError}\n` : `${lt('claude_limits', {}, { locale })}\n${claudeError}\n`);
  } else if (usage) {
    const hasSonnetOnly = hasLimitPercentage(usage?.sonnetOnly);
    const weeklyThreshold = thresholdToPercent(resolveWeeklyQueueThreshold('claude', options?.subscriptionMonthlyUsd).value);
    if (hasLimitPercentage(usage?.currentSession)) claudeSections.push(formatLimitWindowSection(useShortClaudeLabels ? lt('five_hour_limit_session', {}, { locale }) : lt('claude_5_hour_session', {}, { locale }), usage.currentSession, 5, DISPLAY_THRESHOLDS.CLAUDE_5_HOUR_SESSION, { locale }));
    if (hasLimitPercentage(usage.allModels) || !options?.availableWindowsOnly) {
      claudeSections.push(formatLimitWindowSection(useShortClaudeLabels && !hasSonnetOnly ? lt('current_week', {}, { locale }) : lt('current_week_all_models', {}, { locale }), usage.allModels, 168, weeklyThreshold, { locale }));
    }
    if (hasSonnetOnly || (!useShortClaudeLabels && !options?.availableWindowsOnly)) {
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
    return formatCodeBlock([...sections, ...claudeSections, ...extraSections.filter(Boolean)].join('\n'));
  }
  const markdownSections = [];
  if (sections.length || (!claudeHeading && claudeSections.length)) markdownSections.push(formatCodeBlock(claudeHeading ? sections.join('\n') : [...sections, ...claudeSections].join('\n')));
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
  const meters = getDisplayableCodexMeters(codexLimits);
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
  const hasPrimaryLimits = hasPrimaryCodexLimits(codexLimits);
  if (meters.length > 0) {
    section += `\n${lt('additional_codex_limits', {}, { locale })}\n`;
    for (const limit of meters) {
      const name = String(limit.limitName || 'additional').replaceAll('`', "'");
      if (!hasPrimaryLimits) {
        section += `${name}\n`;
        if (hasLimitPercentage(limit.currentSession)) section += formatLimitWindowSection(lt('session', {}, { locale }), limit.currentSession, 5, DISPLAY_THRESHOLDS.CODEX_5_HOUR_SESSION, { locale });
        if (hasLimitPercentage(limit.allModels)) section += formatLimitWindowSection(lt('week', {}, { locale }), limit.allModels, 168, weeklyThreshold, { locale });
        continue;
      }
      const sessionPct = limit.currentSession?.percentage;
      const weeklyPct = limit.allModels?.percentage;
      const windowTexts = [];
      if (hasLimitPercentage(limit.currentSession)) windowTexts.push(`${lt('session', {}, { locale })} ${Math.floor(sessionPct)}%`);
      if (hasLimitPercentage(limit.allModels)) windowTexts.push(`${lt('week', {}, { locale })} ${Math.floor(weeklyPct)}%`);
      section += `${name}: ${windowTexts.join(', ')}\n`;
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
 * Values are loaded from lib/config/config.mjs which supports environment variable overrides.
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
  if (routed) {
    selectAuthority(getLimitCache(), 'claude', null, null);
    return recordSample('claude', routed, { source: 'router' });
  }
  try {
    credentialsPath ??= await resolveClaudeAuthorityCredentialsPath();
  } catch (error) {
    selectAuthority(getLimitCache(), 'claude', null, null);
    return recordSample('claude', unavailableClaudeStorage(error), { source: 'unavailable' });
  }
  fetchLimits ??= () => getClaudeUsageLimits(verbose, credentialsPath);
  return getCachedUsageLimits({ key: 'claude', fetchLimits, credentialsPath, verbose, cache: getLimitCache(), ttlMs: CACHE_TTL.USAGE_API, validateCredentials: claudeLimitsAuthAdmission(credentialsPath, verbose) });
}

export async function getCachedCodexLimits(verbose = false, { authPath = resolveLimitsCredentialPaths().codex, fetchLimits = () => getCodexUsageLimits(verbose, authPath) } = {}) {
  const routed = await getSelectedRouterLimits('codex', { verbose });
  if (routed) {
    selectAuthority(getLimitCache(), 'codex', null, null);
    return recordSample('codex', routed, { source: 'router' });
  }
  try {
    authPath = await resolveCodexLimitsAuthPath(authPath);
  } catch (error) {
    selectAuthority(getLimitCache(), 'codex', null, null);
    return recordSample('codex', unavailableCodexStorage(error), { source: 'unavailable' });
  }
  return getCachedUsageLimits({ key: 'codex', fetchLimits, credentialsPath: authPath, verbose, cache: getLimitCache(), ttlMs: CACHE_TTL.USAGE_API, validateCredentials: codexLimitsAuthAdmission(authPath, verbose) });
}

export async function getCachedAntigravityLimits(verbose = false, { env = process.env, run } = {}) {
  return getAntigravityLimits({ env, run, cache: getLimitCache(), ttlMs: CACHE_TTL.API, verbose });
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
  if (cached && (cached.memory?.expiresAt ?? Infinity) > Date.now()) {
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
  if (cached && (cached.cpuLoad?.expiresAt ?? Infinity) > Date.now()) {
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
  if (cached && (cached.diskSpace?.expiresAt ?? Infinity) > Date.now()) {
    if (verbose) console.log('[VERBOSE] /limits-cache: Using cached disk info');
    return cached;
  }
  const result = await getDiskSpaceInfo(verbose);
  if (result.success) cache.set('disk', result, CACHE_TTL.SYSTEM);
  return result;
}
export async function getAllCachedLimits(verbose = false, { tool, chatId } = {}) {
  const readers = { claude: getCachedClaudeLimits, codex: getCachedCodexLimits, antigravity: getCachedAntigravityLimits, github: getCachedGitHubLimits, memory: getCachedMemoryInfo, cpu: getCachedCpuInfo, disk: getCachedDiskInfo, claudeSubscription: getCachedClaudeSubscription, codexSubscription: getCachedCodexSubscription, telegram: debug => getTelegramRateLimits(debug, chatId) };
  const selected = Object.entries(readers).filter(([name]) => !tool || name === tool || name === tool + 'Subscription');
  return Object.fromEntries(await Promise.all(selected.map(async ([name, read]) => [name, await read(verbose)])));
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
  getCachedAntigravityLimits,
  getCachedClaudeSubscription,
  getCachedCodexSubscription,
  getCachedGitHubLimits,
  getCachedMemoryInfo,
  getCachedCpuInfo,
  getCachedDiskInfo,
  getAllCachedLimits,
};
