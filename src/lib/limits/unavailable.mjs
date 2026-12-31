/**
 * Temporary /limits failures (issue #4053).
 *
 * A provider usage endpoint that answers HTTP 503 (or 5xx, 408, 425, a timeout,
 * or a network error) is not telling us anything about the account: the limits
 * are simply unavailable *right now*. Before #4053 /limits printed the raw
 * "Failed to fetch usage from API: 503", which read like a permanent failure.
 * These helpers give such failures `failureKind: 'temporary'` (never cached by
 * getCachedUsageLimits, so the next /limits call retries) and a localized
 * message that says exactly that.
 */

import { lt, resolveLimitLocale } from './i18n.mjs';
import { limitsAuthenticationExpired } from './usage-limits-cache.mjs';

const PROVIDER_LABELS = Object.freeze({ claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' });

// A transport success can still carry an API rejection. Keep provider text
// out of diagnostics and never let cached credentials turn it into a plan.
export function limitsPayloadFailure(data, provider, authExpiresAt) {
  const record = data !== null && typeof data === 'object' && !Array.isArray(data);
  const errors = Array.isArray(data?.errors) ? data.errors.length : data?.errors;
  if (record && !data.error && !errors && data.success !== false && data.type !== 'error') return null;
  const type = data?.error?.type ?? data?.error?.code;
  if (['authentication_error', 'invalid_token', 'invalid_grant'].includes(type)) return { success: false, failureKind: 'auth', error: 'The provider rejected authentication. Check the account and sign in again.' };
  if (['overloaded_error', 'api_error', 'rate_limit_error'].includes(type)) return { ...temporaryLimitsFailure(provider, { cause: 'provider' }), authenticated: authExpiresAt !== undefined, authExpiresAt };
  return { success: false, failureKind: 'metadata', error: 'The provider returned an invalid or unsuccessful response. Check the account and try again.' };
}

/** HTTP statuses that describe the provider's state, not the account's. */
export function isTemporaryLimitsHttpStatus(status) {
  const code = Number(status);
  return Number.isInteger(code) && (code >= 500 || code === 408 || code === 425);
}

/**
 * Build the failure result for a temporarily unavailable usage endpoint.
 *
 * @param {'claude'|'codex'|string} provider
 * @param {{status?: number, statusText?: string, cause?: 'timeout'|'network'|'provider'}} details
 */
export function temporaryLimitsFailure(provider, { status = null, statusText = '', cause = null } = {}) {
  const result = { success: false, failureKind: 'temporary', provider, httpStatus: status ?? null, httpStatusText: statusText || '', cause: cause || (status ? 'http' : 'network') };
  result.error = describeLimitsFailure(result);
  return result;
}

/** Map a caught fetch error to a temporary-failure cause. */
export function limitsFetchErrorCause(error) {
  return error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network';
}

function reasonText(result, locale) {
  if (result.cause === 'timeout') return lt('retry_reason_timeout', {}, { locale });
  if (result.cause === 'provider') return lt('unavailable', {}, { locale });
  if (result.cause === 'network' || !result.httpStatus) return lt('retry_reason_network', {}, { locale });
  return `HTTP ${result.httpStatus}${result.httpStatusText ? ` ${result.httpStatusText}` : ''}`;
}

/**
 * Text to show for a failed limits lookup. Temporary failures get the
 * localized "temporarily unavailable … retried on the next /limits call"
 * sentence; every other failure keeps its own error message.
 */
export function describeLimitsFailure(result, options = {}) {
  if (!result || result.success) return null;
  if (result.failureKind !== 'temporary') return result.error || lt('unavailable', {}, options);
  const locale = resolveLimitLocale(options);
  const provider = PROVIDER_LABELS[String(result.provider || '').toLowerCase()] || result.provider || '';
  return lt('temporarily_unavailable', { provider, reason: reasonText(result, locale) }, { locale });
}

export function describeAuthenticatedLimitsFailure(result, options = {}) {
  if (!result?.authenticated || limitsAuthenticationExpired(result) || !['temporary', 'rate_limited'].includes(result.failureKind)) return null;
  return describeLimitsFailure(result, options);
}

export default { isTemporaryLimitsHttpStatus, temporaryLimitsFailure, limitsFetchErrorCause, describeLimitsFailure };
