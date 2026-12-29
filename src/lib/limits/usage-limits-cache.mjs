/**
 * Caching for the Claude and Codex usage APIs (issue #2571).
 */
import { recordSample, selectAuthority } from './sample-health.mjs';
import { lstat, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

export { parseRetryAfterMs } from '../network/retry.mjs';

/**
 * File identity plus a bounded content digest: same-size rewrites can share
 * mtime/ctime even with nanosecond stats on a coarse container filesystem.
 * The digest is only an internal equality key; never log it or file bytes.
 */
async function credentialsVersion(path) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await handle.stat({ bigint: true });
    const limit = 1024 * 1024;
    if (!before.isFile() || before.size > BigInt(limit)) return null;
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(16 * 1024);
    let total = 0;
    while (total <= limit) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, limit + 1 - total));
      if (!bytesRead) break;
      total += bytesRead;
      if (total > limit) return null;
      hash.update(buffer.subarray(0, bytesRead));
    }
    const after = await handle.stat({ bigint: true });
    const identity = info => `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`;
    if (identity(before) !== identity(after) || identity(after) !== identity(await lstat(path, { bigint: true }))) return null;
    return `${identity(after)}:${hash.digest('hex')}`;
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

// Explicit cache resets must also separate pending work: an old consumer may
// still be completing after stop(). Keep coalescing within its cache instance.
const usageLimitsInFlightByCache = new WeakMap();

export const changedLimitsAuthentication = () => ({ success: false, failureKind: 'auth', storage: true, cause: 'transient', error: 'Authentication changed while reading limits. Please retry.' });

async function authenticationMatches(credentialsPath, version, validateCredentials) {
  if (validateCredentials && !(await validateCredentials())) return false;
  if (version !== (await credentialsVersion(credentialsPath))) return false;
  // Hashing yields to other writers. Its unchanged auth file does not prove
  // that the selected directory or private configuration is still admissible.
  return !validateCredentials || (await validateCredentials());
}

// Take this snapshot before reading the bearer credential, then check it before
// dispatch and after the complete response. Digests stay internal to this module.
export async function captureLimitsAuthentication(credentialsPath, validateCredentials) {
  const version = await credentialsVersion(credentialsPath);
  return async () => version !== null && (await authenticationMatches(credentialsPath, version, validateCredentials));
}

export function limitsAuthenticationExpired(result) {
  return result?.authExpiresAt != null && Date.now() >= result.authExpiresAt;
}

/**
 * Shared cache for the Claude and Codex usage APIs.
 *
 * Issue #2571: the production log has 564 Codex 401s (one every ~64s while a
 * Codex task waited) and 131 Claude 429s, often in pairs two seconds apart.
 * Before, only Claude errors containing "Rate limited" were cached — but the
 * 429 message says "has reached rate limit", so nothing was — and 401s were
 * never cached at all. Now:
 * - a 429 is cached for the longer of the usage TTL and Retry-After, unless
 *   the credentials change;
 * - an auth failure is cached until the TTL ends or the credentials file
 *   changes (the CLI refreshed the token), whichever comes first;
 * - results tied to an access token are invalid after its known expiry;
 * - concurrent callers share one in-flight request.
 *
 * @param {Object} params
 * @param {string} params.key - Cache key ('claude' or 'codex')
 * @param {Function} params.fetchLimits - () => Promise<result>
 * @param {string} params.credentialsPath - File identity used to version cached results
 * @param {boolean} params.verbose
 * @param {{get: Function, set: Function, delete: Function}} params.cache - The /limits cache
 * @param {number} params.ttlMs - TTL of a successful result
 * @param {Function} [params.validateCredentials] - Revalidate selected storage before using or publishing a result
 */
export async function getCachedUsageLimits({ key, fetchLimits, credentialsPath, verbose, cache, ttlMs: usageTtlMs, validateCredentials }) {
  if (validateCredentials && !(await validateCredentials())) {
    selectAuthority(cache, key, null, null);
    return recordSample(key, { success: false, failureKind: 'auth', storage: true, error: 'Authentication storage is unavailable or unsafe.' });
  }
  let usageLimitsInFlight = usageLimitsInFlightByCache.get(cache);
  if (!usageLimitsInFlight) {
    usageLimitsInFlight = new Map();
    usageLimitsInFlightByCache.set(cache, usageLimitsInFlight);
  }
  // Never reuse another home/account's result, including in-flight requests.
  const provider = key;
  key = `${key}:${resolve(credentialsPath)}`;
  const version = await credentialsVersion(credentialsPath);
  if (validateCredentials && !(await validateCredentials())) return changedLimitsAuthentication();
  const selected = selectAuthority(cache, provider, key, version);
  const sample = (result, until) => recordSample(provider, result, { source: credentialsPath.includes('/.hive-mind-auth/') ? 'shared' : 'local', generation: selected.generation, until });
  const minutes = Math.round(usageTtlMs / 60000);
  const cached = cache.get(key, usageTtlMs);
  if (cached && version !== null && cached.credentialsVersion === version && !limitsAuthenticationExpired(cached.result)) {
    if (verbose) console.log(`[VERBOSE] /limits-cache: Using cached ${provider} limits (TTL: ${minutes} minutes)`);
    return cached.result;
  }
  const failure = cache.get(`${key}-failure`);
  if (failure) {
    if (version !== null && Date.now() < failure.until && version === failure.credentialsVersion && !limitsAuthenticationExpired(failure.result)) {
      if (verbose) console.log(`[VERBOSE] /limits-cache: Using cached ${provider} ${failure.result.failureKind} failure (not calling the usage API again until ${new Date(failure.until).toISOString()})`);
      return failure.result;
    }
    if (verbose) console.log(`[VERBOSE] /limits-cache: Credentials changed or expired since the ${provider} failure, fetching again`);
    cache.delete(`${key}-failure`);
  }
  const requestKey = version === null ? Symbol() : `${key}:${selected.generation}`;
  if (usageLimitsInFlight.has(requestKey)) {
    if (verbose) console.log(`[VERBOSE] /limits-cache: Joining in-flight ${provider} limits request`);
    const result = await usageLimitsInFlight.get(requestKey);
    return (await authenticationMatches(credentialsPath, version, validateCredentials)) && selected.valid() && !limitsAuthenticationExpired(result) ? result : changedLimitsAuthentication();
  }
  if (verbose) console.log(`[VERBOSE] /limits-cache: Cache miss for ${provider} limits, fetching from API...`);
  const request = (async () => {
    // A retired request must neither reach the caller nor overwrite a newer
    // generation's cache entry, even when its HTTP response was successful.
    const result = await fetchLimits();
    if (!(await authenticationMatches(credentialsPath, version, validateCredentials)) || !selected.valid()) return changedLimitsAuthentication();
    if (limitsAuthenticationExpired(result)) return changedLimitsAuthentication();
    if (version === null) return sample(result.success ? changedLimitsAuthentication() : result);
    let until = null;
    if (result.success) {
      until = Date.now() + usageTtlMs;
      cache.set(key, { result, credentialsVersion: version }, usageTtlMs);
    } else if (result.failureKind === 'rate_limited' || (result.failureKind === 'auth' && !result.storage)) {
      const ttlMs = Math.max(usageTtlMs, result.retryAfterMs || 0);
      until = Date.now() + ttlMs;
      cache.set(`${key}-failure`, { result, credentialsVersion: version, until }, ttlMs);
      if (verbose) console.log(`[VERBOSE] /limits-cache: Cached ${provider} ${result.failureKind} failure for ${Math.round(ttlMs / 60000)} minutes${result.failureKind === 'auth' ? ' or until the credentials file changes' : ''}`);
    } else if (verbose && result.failureKind === 'temporary') {
      // Issue #4053: a 5xx/timeout says nothing about the account, so the next /limits call asks again.
      console.log(`[VERBOSE] /limits-cache: Not caching temporary ${provider} failure (${result.httpStatus ? `HTTP ${result.httpStatus}` : result.cause || 'network'}); the next /limits call retries`);
    }
    return sample(result, until);
  })();
  usageLimitsInFlight.set(requestKey, request);
  try {
    return await request;
  } finally {
    usageLimitsInFlight.delete(requestKey);
  }
}
