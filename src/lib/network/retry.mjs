// Keep this module usable before CLI dependencies have been installed.
import { setTimeout as sleep } from 'node:timers/promises';
import { createNetworkRetryWindow } from './retry-window.mjs';
import { responseEvidence, networkFailure, backoff, withNetworkSlot } from './policy.mjs';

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

export function retryFloor(error, now = Date.now()) {
  const { header, status, throttled } = responseEvidence(error);
  const server = Date.parse(header('date'));
  const base = Number.isFinite(server) ? server : now;
  const reset = Number(header('x-ratelimit-reset')) * 1000;
  const primary = throttled && String(header('x-ratelimit-remaining')) === '0' && Number.isFinite(reset) ? Math.max(0, reset - base) : 0;
  const delay = Math.max(primary, parseRetryAfterMs(header('retry-after'), base) || 0, 1000 * (Number(error?.response?.parameters?.retry_after ?? error?.parameters?.retry_after) || 0));
  if (delay > 0 && Number.isFinite(delay)) return delay;
  return throttled && status !== 429 ? 60000 : 0;
}

const transientStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);
export function isRetryableConnectionError(error, readOnly = true, { allowPreTlsReset = false } = {}) {
  const fault = networkFailure(error, { write: !readOnly });
  return fault.retry && !['service', 'throttled'].includes(fault.code) && (readOnly || (fault.certainty === 'unsent' && (fault.code !== 'pre-tls' || allowPreTlsReset)));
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
export async function retryNetwork(request, { signal, timeoutMs, readOnly = true, read = response => response, sleepImpl = sleep, log = trace, retryRateLimit = true, canRetry, networkRetryBudgetMs, maxAttempts, random = sleepImpl === sleep ? Math.random : () => 0.5, service } = {}) {
  const window = createNetworkRetryWindow({ signal, networkRetryBudgetMs });
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
  for (let attempt = 1; ; attempt++) {
    throwIfAborted(signal);
    let response;
    let failure;
    let transport = false;
    let retryAfter;
    try {
      const invoke = async () => {
        if (Date.now() >= deadline) throw new globalThis.DOMException('Request deadline exceeded', 'TimeoutError');
        response = await request(deadline === Infinity ? timeoutMs : Math.max(1, deadline - Date.now()));
        const status = response?.status;
        const limited = status === 403 && responseEvidence({ response }).throttled;
        if (!readOnly || (!limited && !transientStatuses.has(status) && !(status >= 500 && status <= 599)) || ((limited || status === 429) && !retryRateLimit)) return { value: await read(response) };
        retryAfter = retryFloor({ response });
      };
      const budget = deadline === Infinity ? null : AbortSignal.timeout(Math.min(2147483647, Math.max(1, deadline - Date.now())));
      const admission = budget && signal instanceof AbortSignal ? AbortSignal.any([signal, budget]) : budget || signal;
      const completed = service ? await withNetworkSlot(service, admission, invoke) : await invoke();
      if (completed) return completed.value;
    } catch (error) {
      // Once a response exists, a body read failure cannot be a pre-connect failure.
      if (response && (!readOnly || response.ok === false)) throw error;
      throwIfAborted(signal);
      const fault = networkFailure(error, { write: !readOnly, received: Boolean(response) });
      if (!fault.retry || (!readOnly && (fault.certainty !== 'unsent' || fault.code === 'pre-tls'))) throw error;
      transport = !['malformed', 'service', 'throttled'].includes(fault.code);
      if (fault.code === 'throttled' && !retryRateLimit) throw error;
      retryAfter = retryFloor(error);
      failure = error;
    }
    // Received HTTP errors retain their own short policy. Only a transport
    // outage can consume the longer window.
    const delay = transport ? window.next(attempt, backoff(1, { random })) : window.reserve(backoff(attempt, { random, after: retryAfter ?? 0 }));
    if (delay === null || attempt >= (maxAttempts ?? (transport ? Infinity : 3)) || Date.now() + delay >= deadline || retryAfter > 300000 || signal?.aborted || (canRetry && !(await canRetry()))) {
      if (failure) throw failure;
      return read(response);
    }
    if (!failure && response.body?.cancel) {
      try {
        await response.body.cancel();
      } catch {
        trace('Response stream cancellation was not confirmed before retry');
      }
    }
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
    if (canRetry && !(await canRetry())) throw new Error('Request credentials changed during retry');
    throwIfAborted(signal);
    if (window.expired() || Date.now() >= deadline) {
      if (failure) throw failure;
      // The retryable response was discarded before sleeping. Preserve its
      // status without attempting to return a cancelled response body.
      throw Object.assign(new globalThis.DOMException('Request deadline exceeded during backoff', 'TimeoutError'), { status: response.status });
    }
  }
}

export function fetchWithRetry(url, init = {}, { fetchImpl = globalThis.fetch, attemptTimeoutMs = 30_000, ...options } = {}) {
  const signal = init.signal ?? url?.signal;
  const method = (init.method ?? url?.method ?? 'GET').toUpperCase();
  const readOnly = method === 'GET' || method === 'HEAD';
  const body = init.body ?? url?.body;
  let service;
  try {
    service = new URL(url?.url ?? url).origin;
  } catch {
    /* fetch validates relative or custom inputs */
  }
  const request = async remaining => {
    const deadline = AbortSignal.timeout(Math.max(1, Math.min(remaining ?? Infinity, attemptTimeoutMs)));
    const attemptSignal = signal instanceof AbortSignal ? AbortSignal.any([signal, deadline]) : (signal ?? deadline);
    // network-retry-ok: retryNetwork drives this callback for replayable requests.
    return fetchImpl(url, { ...init, signal: attemptSignal });
  };
  // Streams and Request bodies cannot be reused.
  if (body != null && typeof body !== 'string') return retryNetwork(request, { service, ...options, signal, readOnly: false, maxAttempts: 1 });
  return retryNetwork(request, { service, ...options, signal, readOnly });
}

export const fetchJsonWithRetry = (url, init, options) => fetchWithRetry(url, init, { ...options, read: async response => ({ response, data: response.ok ? await response.json() : null }) });
