// This leaf is also loaded by the bootstrapper and the release CLI. Never
// serialize the original exception (URLs, argv, bodies, credentials, etc).
import { collectErrorText, hasNetworkEof, isTlsInterruption, NETWORK_TRANSIENT_PATTERNS } from '../runtime/errors/transient-errors.mjs';

const beforeConnect = new Set(['EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
const lost = new Set(['ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'ERR_STREAM_PREMATURE_CLOSE', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH']);
const cert = /CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|ERR_TLS_CERT_ALTNAME_INVALID|SELF_SIGNED_CERT|UNABLE_TO_(?:VERIFY|GET_ISSUER)|certificate (?:verify failed|has expired|signed by unknown authority|is not trusted)|self.signed certificate|hostname.*does not match.*certificate|host key verification failed/i;

export function responseEvidence(error, text = collectErrorText(error)) {
  let current = error;
  for (let depth = 0; depth < 5 && current?.cause && !current.response && !current.status; depth++) current = current.cause;
  const response = current?.response ?? current;
  const status = Number(response?.error_code ?? response?.status ?? text.match(/\bHTTP(?: status)?[ :]+([45]\d\d)\b/i)?.[1]);
  const headers = response?.headers;
  const header = name => headers?.get?.(name) ?? headers?.[Object.keys(headers ?? {}).find(key => key.toLowerCase() === name)] ?? text.match(new RegExp('^' + name + ':[ \\t]*(.+)$', 'im'))?.[1]?.trim();
  const message = response?.data?.message ?? response?.message ?? '';
  const limit = /(?:secondary rate limit|rate limit exceeded|exceeded (?:a |the )?(?:api )?rate limit)/i.test(text + ' ' + message);
  const throttled = status === 429 || ((status === 403 || !status) && (limit || (status === 403 && (String(header('x-ratelimit-remaining')) === '0' || !!header('retry-after')))));
  return { status, header, throttled };
}

export function networkFailure(error, { write = false, received = false, stage = 'request', cli = false } = {}) {
  const cause = error?.cause ?? error;
  const source = String(cause?.code ?? '');
  const text = collectErrorText(error);
  const { status, throttled } = responseEvidence(error, text);
  const result = (code, transient = false, certainty = write ? 'unknown' : 'read') => ({ code, stage, certainty, transient, retry: transient && (!write || certainty === 'unsent' || certainty === 'refused') });
  if (error?.name === 'AbortError' || error?.continuesInBackground) return result('cancelled');
  if (cert.test(source) || cert.test(text)) return result('certificate', false, 'unsent');
  if (status === 401 || status === 407) return result(status === 401 ? 'authentication' : 'proxy-authentication', false, 'refused');
  if (throttled) return result('throttled', true, 'refused');
  if (status === 403) return result('permission', false, 'refused');
  if ([408, 425].includes(status) || (status >= 500 && status <= 599) || /bad gateway|service unavailable|gateway timeout|proxy connect.*failed/i.test(text)) return result('service', true);
  if (status >= 400 && status < 500) return result('rejected', false, 'refused');
  if (!received && !error?.response) {
    if (beforeConnect.has(source)) return result(source, true, 'unsent');
    if (source === 'ECONNRESET' && /(?:^|reason: )Client network socket disconnected before secure TLS connection was established$/i.test(cause.message)) return result('pre-tls', true, 'unsent');
    if (cli && /could not resolve (?:host|proxy)|no such host|no route to host|dial tcp.*connection refused|temporary failure in name resolution|TLS handshake timeout/i.test(text) && !/unexpected eof|connection reset|timed out awaiting response/i.test(text)) return result('connect', true, 'unsent');
  }
  if (error instanceof SyntaxError) return result('malformed', received);
  if (error?.name === 'TimeoutError' || /timed? ?out|deadline exceeded|stream stalled/i.test(text)) return result('timeout', true);
  if (lost.has(source)) return result(source, true);
  if (hasNetworkEof(text) || isTlsInterruption(text) || /broken pipe|recv failure|RPC failed|stream disconnected|premature close|incomplete response(?! returned, reason: max_output_tokens)|truncated response|disconnected before secure tls/i.test(text)) return result('interrupted', true);
  if (!write && cause instanceof AggregateError && cause.errors.some(e => networkFailure(e).retry)) return result('connect', true);
  const lower = text.toLowerCase();
  if (NETWORK_TRANSIENT_PATTERNS.some(pattern => lower.includes(pattern)) || (!error?.cause && error?.message === 'fetch failed')) return result('transport', true);
  return result('unknown');
}

export function backoff(attempt, { base = 250, cap = 300000, after = 0, random = Math.random } = {}) {
  const nominal = Math.min(cap, base * 2 ** Math.min(30, Math.max(0, attempt - 1)));
  return Math.max(after, Math.min(cap, Math.ceil(nominal * (0.8 + 0.4 * random()))));
}

// Per service, only hold capacity during a request. Backoff and sleeping
// operations must not block controls or traffic to other services.
const pools = new Map();
export async function withNetworkSlot(key, signal, run, limit = 6) {
  const pool = pools.get(key) ?? { active: 0, queue: [] };
  pools.set(key, pool);
  if (pool.active >= limit) {
    await new Promise((resolve, reject) => {
      const cancel = () => {
        const i = pool.queue.indexOf(grant);
        if (i >= 0) pool.queue.splice(i, 1);
        reject(signal.reason);
      };
      const grant = () => {
        signal?.removeEventListener?.('abort', cancel);
        resolve();
      };
      pool.queue.push(grant);
      if (signal?.aborted) cancel();
      else signal?.addEventListener?.('abort', cancel, { once: true });
    });
  } else pool.active++;
  try {
    signal?.throwIfAborted?.();
    return await run();
  } finally {
    if (pool.queue.length) pool.queue.shift()();
    else if (--pool.active === 0) pools.delete(key);
  }
}
