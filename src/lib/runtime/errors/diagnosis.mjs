import { readErrorField as read } from './error-formatting.mjs';
import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';

function clean(value) {
  if (value == null) return '';
  try {
    return sanitizeCredentialText(String(value))
      .replace(/\b[\w.+-]+@[\w.-]+\b/g, '[email]')
      .replace(/(\/home\/|\/Users\/)[^/\s]+/g, '$1[user]')
      .replace(/\b(?:chat|user|thread)[_-]?id\s*[=:]\s*-?\d+/gi, '[identifier]')
      .replace(/[\r\n]+/g, ' ')
      .trim();
  } catch {
    return '[withheld because sanitization failed]';
  }
}
function identifier(value) {
  if (Number.isSafeInteger(value)) return value;
  if (typeof value !== 'string') return;
  const sanitized = clean(value);
  return /^[a-z\d_.:-]{1,96}$/i.test(sanitized) ? sanitized : '[withheld]';
}

function evidenceFor(error) {
  const response = read(error, 'response');
  const data = read(response, 'data');
  const errorCode = read(error, 'code');
  const message = clean(typeof error === 'string' ? error : read(error, 'message'));
  const stderr = clean(read(error, 'stderr'));
  const api = clean(read(data, 'message') || (typeof data === 'string' && data) || read(response, 'statusText'));
  const text = [...new Set([message, stderr, api].filter(v => v && v !== 'Error'))];
  const limit = Math.floor(512 / Math.max(1, text.length));
  const headers = read(response, 'headers');
  let requestId = read(error, 'requestId') ?? read(headers, 'x-github-request-id') ?? read(headers, 'x-request-id');
  if (requestId == null && typeof read(headers, 'get') === 'function') {
    try {
      requestId = headers.get('x-github-request-id') ?? headers.get('x-request-id');
    } catch {
      // An unreadable response header must not obscure the primary error.
    }
  }
  return {
    code: identifier(errorCode ?? read(error, 'status') ?? read(response, 'status')),
    exitCode: identifier(read(error, 'exitCode') ?? (Number.isInteger(errorCode) ? errorCode : undefined)),
    signal: identifier(read(error, 'signal')),
    requestId: identifier(requestId),
    detail: text.map(v => v.slice(0, limit)).join(' — ') || 'No error text available',
    truncated: text.some(v => v.length > limit),
  };
}

// Keep operator evidence separate from the short public summary. Never
// forward raw API bodies, commands, stack traces or credentials.
export function diagnoseFailure(operation, error, { attempt: rawAttempt, at: rawTime, secondary = [] } = {}) {
  const attempt = Number.isSafeInteger(rawAttempt) && rawAttempt > 0 ? rawAttempt : undefined;
  const at = typeof rawTime === 'string' && Number.isFinite(Date.parse(rawTime)) ? new Date(rawTime).toISOString() : new Date().toISOString();
  const causes = [];
  const seen = new Set();
  let e = error;
  while (e && !seen.has(e) && seen.size < 8) {
    seen.add(e);
    causes.push(evidenceFor(e));
    e = read(e, 'cause');
  }
  const evidence = causes.map(c => [c.code, c.signal, c.detail, c.truncated && '[truncated]', c.exitCode !== undefined && c.exitCode !== c.code && 'exit ' + c.exitCode, c.requestId && 'request ' + c.requestId].filter(Boolean).join(' ')).join(' ← ');
  const code = causes.find(c => ['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT', 'EISDIR'].includes(c.code))?.code;
  const cause = { EACCES: 'Permission denied', EPERM: 'Operation not permitted', EROFS: 'Read-only filesystem', ENOSPC: 'No space left on device', EDQUOT: 'Disk quota exceeded', EISDIR: 'Expected a file but found a directory' }[code];
  const summary = clean(operation) + ' failed' + (attempt != null ? ' on attempt ' + attempt : '') + '. ' + (cause ? cause + '. Deeper cause unknown.' : 'Cause unknown.');
  const reference = 'Inspect the ' + clean(operation) + ' log at ' + at + '.';
  return { operation: clean(operation), at, attempt, causes, chainTruncated: Boolean(e), secondary: (Array.isArray(secondary) ? secondary : []).map(err => diagnoseFailure('cleanup', err, { attempt })), publicMessage: summary + ' ' + reference, message: summary + ' ' + (evidence || 'No error text available') + (e ? ' [cause chain truncated]' : '') + '. ' + reference };
}
