import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';

// Operator evidence. Public reports should only include the operation and outcome.
export function diagnoseFailure(operation, error, { attempt, at = new Date().toISOString(), secondary = [] } = {}) {
  const causes = [];
  const seen = new Set();
  for (let e = error; e && !seen.has(e) && seen.size < 8; e = e.cause) {
    seen.add(e);
    const clean = value =>
      sanitizeCredentialText(String(value ?? ''))
        .replace(/\b[\w.+-]+@[\w.-]+\b/g, '[email]')
        .replace(/(\/home\/|\/Users\/)[^/\s]+/g, '$1[user]')
        .trim();
    const message = clean(typeof e === 'string' ? e : e.message);
    const stderr = clean(e.stderr || e.response?.statusText);
    const detail = [...new Set([message, stderr].filter(v => v && v !== 'Error'))].join(' — ');
    causes.push({ code: e.code ?? e.status ?? e.response?.status, signal: e.signal, requestId: e.requestId ?? e.response?.headers?.['x-github-request-id'], detail: detail.slice(0, 512) || 'No error text available', truncated: detail.length > 512 });
  }
  const evidence = causes.map(c => [c.code, c.signal, c.detail, c.truncated && '[truncated]'].filter(Boolean).join(' ')).join(' ← ');
  return { operation, at, attempt, causes, secondary: secondary.map(e => diagnoseFailure('cleanup', e, { attempt })), message: `${operation} failed. Cause unknown. ${evidence || 'No error text available'}. Inspect the ${operation} log at ${at}.` };
}
