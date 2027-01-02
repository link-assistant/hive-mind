import { networkFailure, responseEvidence } from '../network/policy.mjs';
import { fetchWithRetry, retryNetwork } from '../network/retry.mjs';
import { execFile } from 'node:child_process';
import { hosts, hostingEnvironment } from './hosts.mjs';

export function execute(file, args, input, options = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: 60000, maxBuffer: 16 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(new Error(stderr.trim() || `${file} failed (${error.code})`), { code: error.code, stderr }));
      else resolve(stdout);
    });
    child.stdin?.on('error', error => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.stdin?.end(input);
  });
}

export function credentials(name, env = process.env) {
  if (name === 'gitlab') return { token: env.GITLAB_TOKEN || env.GLAB_TOKEN || env.GITLAB_ACCESS_TOKEN, gitUser: 'oauth2' };
  if (name === 'bitbucket') return { token: env.BITBUCKET_API_TOKEN || env.BITBUCKET_ACCESS_TOKEN || env.BITBUCKET_TOKEN || env.BITBUCKET_APP_PASSWORD, apiUser: env.BITBUCKET_EMAIL || env.BITBUCKET_USERNAME, gitUser: env.BITBUCKET_USERNAME || (env.BITBUCKET_API_TOKEN ? 'x-bitbucket-api-token-auth' : 'x-token-auth') };
  return { token: env.GH_TOKEN || env.GITHUB_TOKEN, gitUser: 'x-access-token' };
}

// The task image may lack glab even though the operator logged in on the
// host. Read only the configured public host, never the entire CLI config.
export async function taskCredentials(provider, env, run = execute) {
  const vars = hostingEnvironment(provider, env);
  if (provider === 'gitlab' && !credentials(provider, vars).token) {
    try {
      const token = (await run('glab', ['config', 'get', 'token', '--host', hosts.gitlab.hostname], undefined, { env, timeout: 10000 })).trim();
      if (token) vars.GITLAB_TOKEN = token;
    } catch {
      // Public reads need no token. The task handles required auth failures.
    }
  }
  return vars;
}

export const missingFeature = error => error.code === 'ENOENT' || /^\s*(?:error:\s*)?(?:unknown (?:command|flag|shorthand flag)|unrecognized option|unsupported (?:command|flag)|unknown JSON field)\b/i.test(error.stderr || '');

function cliFailure(error, diagnostic) {
  // Native CLI errors include stderr twice, often with private API data.
  if (typeof error.stderr !== 'string') return error;
  const { status, throttled } = responseEvidence(error);
  const { code } = networkFailure(error, { cli: true });
  const reason = /(?:pull|merge) request already exists/i.test(error.stderr) ? 'a pull request already exists' : throttled ? 'rate limit' : code;
  const http = Number.isInteger(status) && status >= 400 && status <= 599;
  return Object.assign(new Error(`${diagnostic}${http ? ' HTTP ' + status : ''} (${reason})`), { code: Number.isInteger(error.code) ? error.code : code, ...(http && { status }) });
}

function parseReply(text, diagnostic) {
  let value;
  try {
    value = text.trim() ? JSON.parse(text) : null;
  } catch {
    // JSON.parse can include the server's private response in its message.
    throw new SyntaxError(`${diagnostic} returned malformed JSON`);
  }
  if (value?.error != null || (value?.errors != null && (!Array.isArray(value.errors) || value.errors.length))) throw new Error(`${diagnostic} returned an API error envelope`);
  return value;
}

export class Transport {
  constructor(name, { run = execute, fetch = globalThis.fetch, env = process.env, trace, signal, maxAttempts = 3, apiOnly = false } = {}) {
    this.host = hosts[name];
    this.run = run;
    this.fetch = fetch;
    this.env = env;
    this.signal = signal;
    this.maxAttempts = maxAttempts;
    this.trace = trace;
    this.apiOnly = apiOnly;
  }

  async request(endpoint, { method = 'GET', body, raw = false, headersOnly = false, form, signal = this.signal, redirects = 0 } = {}) {
    const { name, api, cliTool, hostname } = this.host;
    const graphql = name === 'gitlab' && endpoint === 'graphql';
    const url = new URL(endpoint, api);
    if (!url.href.startsWith(api) || url.username || url.password) throw new Error('Rejected a foreign API endpoint');
    const path = url.href.slice(api.length);
    const input = body === undefined ? undefined : JSON.stringify(body);
    const { token, apiUser } = credentials(name, this.env);
    const diagnostic = `${this.host.displayName} ${method}`;
    if (cliTool && !this.apiOnly && !form) {
      const args = ['api', path, '--hostname', hostname, '--method', method];
      if (headersOnly) args.push('--include');
      if (input !== undefined) args.push('--input', '-', '-H', 'Content-Type: application/json');
      this.trace?.(`${diagnostic} via ${cliTool}`);
      try {
        const env = name === 'gitlab' && token ? { ...this.env, GITLAB_TOKEN: token } : this.env;
        const invoke = remaining => this.run(cliTool, args, input, { env, signal, timeout: remaining });
        const text = await retryNetwork(invoke, {
          signal,
          service: hostname,
          timeoutMs: 60000,
          maxAttempts: this.maxAttempts,
          readOnly: method === 'GET' || method === 'HEAD',
          read: value => {
            if (!headersOnly && !raw) return parseReply(value, diagnostic);
            return value;
          },
        });
        if (headersOnly) {
          const headers = new globalThis.Headers();
          for (const line of text.split(/\r?\n/)) {
            if (!line) break;
            const field = /^(ratelimit-(?:limit|remaining|reset)):\s*(\d+)/i.exec(line);
            if (field) headers.set(field[1], field[2]);
          }
          return { headers };
        }
        return text;
      } catch (error) {
        // A timeout, malformed reply, or remote rejection can follow a
        // successful mutation. Only retry failures known to precede a request.
        if (!missingFeature(error) && !(token && /^\s*(?:To get started with .+auth login|not logged in|not authenticated)/i.test(error.stderr || ''))) throw cliFailure(error, diagnostic);
        if (error.code === 'ENOENT') this.apiOnly = true;
        this.trace?.(`${cliTool} unavailable for this request, using REST`);
      }
    }
    const headers = { Accept: raw ? '*/*' : 'application/json' };
    if (token) headers.Authorization = apiUser ? `Basic ${Buffer.from(`${apiUser}:${token}`).toString('base64')}` : `Bearer ${token}`;
    if (input !== undefined) headers['Content-Type'] = 'application/json';
    this.trace?.(`${diagnostic} via REST`);
    const jobLog = name === 'github' && raw && /^repos\/[^/]+\/[^/]+\/actions\/jobs\/\d+\/logs$/.test(path);
    // Complete parsing inside the read attempt. A successful status alone
    // cannot certify a complete body, and a partial mutation is never replayed.
    const read = async response => {
      if (!response.ok) return { response };
      const text = await response.text();
      return { response, value: raw ? text : headersOnly ? response : parseReply(text, diagnostic) };
    };
    let { response, value } = await fetchWithRetry(graphql ? 'https://gitlab.com/api/graphql' : url.href, { method, headers, body: form ?? input, redirect: (name === 'bitbucket' || jobLog) && method === 'GET' ? 'manual' : 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000) }, { fetchImpl: this.fetch, read, timeoutMs: 60000, maxAttempts: this.maxAttempts });
    if (jobLog && response.status === 302) {
      // GitHub issues a temporary signed URL. Do not send the API credential
      // to the log storage host or follow any further redirects.
      const storage = new URL(response.headers.get('location'));
      await response.body?.cancel();
      if (storage.protocol !== 'https:' || storage.username || storage.password) throw new Error('Invalid job log redirect');
      ({ response, value } = await fetchWithRetry(storage.href, { method: 'GET', redirect: 'error', signal: signal ?? AbortSignal.timeout(60000) }, { fetchImpl: this.fetch, read, timeoutMs: 60000, maxAttempts: this.maxAttempts }));
    }
    // Bitbucket's diff and diffstat endpoints redirect to a revision pair.
    // Re-enter through the origin check before sending any credentials.
    if (name === 'bitbucket' && method === 'GET' && [301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || redirects >= 3) throw new Error('Invalid Bitbucket redirect');
      return this.request(new URL(location, url).href, { raw, headersOnly, signal, redirects: redirects + 1 });
    }
    if (!response.ok) {
      // Preserve idempotent PR recovery without logging arbitrary response
      // bodies, which can include private branch names or request details.
      if (method === 'POST' && /\/(?:pulls|merge_requests|pullrequests)$/.test(path) && [400, 409, 422].includes(response.status)) {
        const detail = await response.text().catch(() => '');
        if (/(?:pull|merge) request already exists/i.test(detail)) throw Object.assign(new Error(`${diagnostic} HTTP ${response.status} (a pull request already exists)`), { status: response.status });
      }
      const tracker = name === 'bitbucket' && path.includes('/issues') && [404, 410].includes(response.status);
      const retryAfter = response.headers?.get?.('retry-after');
      throw Object.assign(new Error(`${diagnostic} HTTP ${response.status}${tracker ? ' (check Bitbucket issue tracker availability and permissions)' : ''}`), { status: response.status, ...(retryAfter && { response: { status: response.status, headers: { 'retry-after': retryAfter } } }) });
    }
    return value;
  }

  async list(endpoint, { limit = Infinity, key, verifyTotal = false, sha } = {}) {
    const items = [];
    let total;
    const bitbucket = this.host.name === 'bitbucket';
    const url = new URL(endpoint, this.host.api);
    const size = Math.min(100, limit);
    if (!size) return items;
    url.searchParams.set(bitbucket ? 'pagelen' : 'per_page', String(size));
    let next = url.href;
    const seen = new Set();
    for (let page = 1; next && items.length < limit; page++) {
      if (seen.has(next)) throw new Error('Repeated API pagination link');
      seen.add(next);
      const data = await this.request(next);
      const values = key ? data[key] : bitbucket ? data.values : data;
      if (!Array.isArray(values)) throw new Error(`Invalid ${this.host.displayName} collection`);
      if (verifyTotal) {
        total ??= data.total_count;
        if (!Number.isSafeInteger(total) || total !== data.total_count || (sha && data.sha !== sha) || items.length + values.length > total) throw new Error('Invalid paginated ' + key + ' inventory');
      }
      items.push(...values);
      if (verifyTotal && items.length === total) break;
      if (bitbucket) {
        next = data.next;
        if (next != null) {
          if (typeof next !== 'string' || !next.trim()) throw new Error('Invalid Bitbucket pagination link');
          const pageUrl = new URL(next, url);
          if (pageUrl.origin !== url.origin || pageUrl.pathname !== url.pathname || pageUrl.username || pageUrl.password || pageUrl.hash) throw new Error('Rejected a foreign Bitbucket pagination link');
          next = pageUrl.href;
        }
      } else {
        url.searchParams.set('page', String(page + 1));
        next = values.length >= size ? url.href : null;
      }
    }
    if (verifyTotal && items.length !== total) throw new Error('Incomplete paginated ' + key + ' inventory');
    return items.slice(0, limit);
  }
}
