import { AsyncLocalStorage } from 'node:async_hooks';
import { isRetryableConnectionError } from '../network/retry.mjs';

// Carry only opaque IDs through nested Telegraf helpers. No payload, Telegram
// identity, URL, error message or stack belongs in a delivery record.
export const deliveryContext = new AsyncLocalStorage();
let sequence = 0;
export function deliveryId() {
  return 's' + ++sequence;
}
export function deliveryCode(error) {
  if (error?.localThrottle) return 'local_throttle';
  const status = error?.response?.error_code ?? error?.error_code;
  if (Number.isInteger(status)) return status;
  const code = error?.cause?.code ?? error?.code;
  if (['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return code;
  return error?.name === 'AbortError' || error?.name === 'TimeoutError' ? error.name : 'unknown';
}
export function deliveryOutcome(error) {
  if (error?.partialDelivery) return 'partial';
  const code = deliveryCode(error);
  if (code === 'local_throttle') return 'deferred';
  if (code === 429) return 'throttled';
  if (code === 400 && /message is not modified/i.test(error.response?.description || error.message)) return 'unchanged';
  if (code === 400 && /message (?:to edit not found|can.t be edited|is not editable)/i.test(error.response?.description || error.message)) return 'uneditable';
  if (code >= 400 && code < 500) return 'refused';
  if (code === 'AbortError' || code === 'TimeoutError') return 'cancelled';
  return isRetryableConnectionError(error, false, { allowPreTlsReset: true }) ? 'unsent' : 'uncertain';
}
export function recordDelivery(operation, outcome, { error, attempt = 1, started = Date.now(), id, verbose = false } = {}) {
  if (!verbose && !error) return;
  const context = deliveryContext.getStore();
  console.log('[telegram-delivery] ' + JSON.stringify({ operation, outcome, code: error ? deliveryCode(error) : undefined, attempt, elapsedMs: Date.now() - started, correlation: id ?? context?.id ?? deliveryId(), stage: context?.stage }));
}
