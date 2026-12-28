// Keep this module usable before CLI dependencies have been installed.
import { setTimeout as sleep } from 'node:timers/promises';
import { createNetworkRetryWindow } from './retry-window.mjs';
import { NETWORK_TRANSIENT_PATTERNS, collectErrorText, hasNetworkEof, isTlsInterruption } from '../runtime/errors/transient-errors.mjs';

/**
 * Parse an HTTP Retry-After header (delta seconds or HTTP-date) into milliseconds.
 *
 * @param {string|null|undefined} retryAfter - Raw header value
 * @param {number} [now] - Current time in ms (for tests)
 * @returns {number|null} Milliseconds to wait, or null when absent/unparseable
 * @see https://github.com/link-assistant/hive-mind/issues/2571
 */
export function parseRetryAfterMs(retryAfter, now = Date.now()) {
  if (retryAfter === null || retryAfter === undefined || retryAfter === '') return null;
  const seconds = Number(retryAfter);
  if (!Number.isNaN(seconds)) return seconds > 0 ? Math.round(seconds * 1000) : null;
  const at = Date.parse(retryAfter);
  return Number.isNaN(at) || at <= now ? null : at - now;
}

const transientStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);
// Some CLIs throw with the response status in stdout or stderr.
const transientServiceMessage = /\b(?:http(?: status)?|status code:?) (?:408|425|429|50[0234])\b|too many requests|bad gateway|service unavailable|gateway timeout/i;
// Even a write can be retried if no connection was established. Never repeat
// a write on a lost response, a generic reset, or a server error.
const beforeConnect = new Set(['EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

export function isRetryableConnectionError(error, readOnly = true, { allowPreTlsReset = false } = {}) {
  if (!error || error.continuesInBackground || error.name === 'AbortError' || error instanceof SyntaxError) return false;
  const cause = error.cause ?? error;
  if (beforeConnect.has(cause.code)) return true;
  // Node reports this exact socket failure before the TLS handshake. A
  // generic ECONNRESET may instead mean that a write lost its response.
  if (allowPreTlsReset && !error.response && cause.code === 'ECONNRESET' && /(?:^|reason: )Client network socket disconnected before secure TLS connection was established$/i.test(cause.message)) return true;
  if (!readOnly) return false;
  if (error.name === 'TimeoutError' || cause.code === 'UND_ERR_SOCKET' || /^UND_ERR_(BODY|HEADERS)_TIMEOUT$/.test(cause.code)) return true;
  if (cause instanceof AggregateError && cause.errors.some(item => isRetryableConnectionError(item))) return true;
  const detail = collectErrorText(error);
  if (hasNetworkEof(detail) || isTlsInterruption(detail)) return true;
  const text = [detail, cause.code].join(' ').toLowerCase();
  if (/temporary failure in name resolution|no such host|unexpected eof|failed to fetch|connection timed out/.test(text)) return true;
  return NETWORK_TRANSIENT_PATTERNS.some(pattern => text.includes(pattern)) || /disconnected before secure tls|network error|network request failed/.test(text) || (!error.cause && error.message === 'fetch failed');
}

const trace = message => {
  if (process.env.HIVE_MIND_NETWORK_DEBUG === '1' || process.argv.includes('--verbose')) console.error(`[network] ${message}`);
};

// Telegraf's abort-controller shim exposes only the aborted flag and
// polling treats AbortError as a clean shutdown (#4392).
export function throwIfAborted(signal) {
  if (typeof signal?.throwIfAborted === 'function') return signal.throwIfAborted();
  if (signal?.aborted) throw signal.reason ?? new globalThis.DOMException('The operation was aborted', 'AbortError');
}

// Keep the caller's deadline across requests, body reads and backoff. Only
// discard a response when we actually retry. Callers own final HTTP errors.
export async function retryNetwork(request, { signal, timeoutMs, readOnly = true, read = response => response, sleepImpl = sleep, log = trace, retryRateLimit = true, canRetry, networkRetryBudgetMs, maxAttempts } = {}) {
  const window = createNetworkRetryWindow({ signal, networkRetryBudgetMs });
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
  for (let attempt = 1; ; attempt++) {
    throwIfAborted(signal);
    let response;
    let failure;
    let transport = false;
    let retryAfter;
    try {
      response = await request(deadline === Infinity ? timeoutMs : Math.max(1, deadline - Date.now()));
      const status = response?.status;
      if (!readOnly || !transientStatuses.has(status) || (status === 429 && !retryRateLimit)) return await read(response);
      retryAfter = parseRetryAfterMs(response.headers?.get?.('retry-after'));
    } catch (error) {
      // Once a response exists, a body read failure cannot be a pre-connect failure.
      if (response && (!readOnly || response.ok === false)) throw error;
      // A caller-supplied signal covers the whole operation. Only our own
      // per-attempt timeout can be renewed on a subsequent request.
      if (error?.continuesInBackground || error instanceof SyntaxError || error?.name === 'AbortError' || (signal && error?.name === 'TimeoutError')) throw error;
      if (!(readOnly && transientServiceMessage.test(collectErrorText(error)))) {
        if (!isRetryableConnectionError(error, readOnly)) throw error;
        transport = true;
      }
      failure = error;
    }
    // Received HTTP errors retain their own short policy. Only a transport
    // outage can consume the longer window.
    const delay = transport ? window.next(attempt, 250) : Math.max(retryAfter ?? 0, 250 * 2 ** (attempt - 1));
    if (delay === null || attempt >= (maxAttempts ?? (transport ? Infinity : 3)) || Date.now() + delay >= deadline || retryAfter > 5000 || signal?.aborted || (canRetry && !(await canRetry()))) {
      if (failure) throw failure;
      return read(response);
    }
    if (!failure && response.body?.cancel) await Promise.resolve(response.body.cancel()).catch(() => {});
    log?.(`${transport ? 'Transport error' : failure ? 'Service error' : 'HTTP ' + response.status}, retry ${attempt} in ${delay} ms`);
    try {
      await sleepImpl(delay, undefined, { signal });
      throwIfAborted(signal);
    } catch (error) {
      // A caller deadline can end the wait between attempts. Keep the last
      // connection error for diagnostics, while honoring explicit cancellation.
      if (failure && signal?.aborted && signal.reason?.name === 'TimeoutError') throw failure;
      throw error;
    }
    if (failure && ((transport && window.expired()) || Date.now() >= deadline)) throw failure;
    if (canRetry && !(await canRetry())) throw new Error('Request credentials changed during retry');
  }
}

export function fetchWithRetry(url, init = {}, { fetchImpl = globalThis.fetch, attemptTimeoutMs = 30_000, ...options } = {}) {
  const signal = init.signal ?? url?.signal;
  const method = (init.method ?? url?.method ?? 'GET').toUpperCase();
  const readOnly = method === 'GET' || method === 'HEAD';
  const body = init.body ?? url?.body;
  // network-retry-ok: retryNetwork drives this callback for replayable requests.
  const request = async () => fetchImpl(url, { ...init, signal: signal ?? AbortSignal.timeout(attemptTimeoutMs) });
  // Streams and Request bodies cannot be reused.
  if (body != null && typeof body !== 'string') return request().then(options.read);
  return retryNetwork(request, { ...options, signal, readOnly });
}

export const fetchJsonWithRetry = (url, init, options) => fetchWithRetry(url, init, { ...options, read: async response => ({ response, data: response.ok ? await response.json() : null }) });
