import { currentHost } from '../../git-hosting/context.mjs';
import { routeRunner } from '../../git-hosting/routing.mjs';
import { repositoryUrl as hostingRepositoryUrl } from '../../git-hosting/context.mjs';
import { fetchWithRetry } from '../../network/retry.mjs';
/**
 * Is GitHub Actions enabled for a repository?
 *
 * When the repository owner disables Actions (Settings → Actions → General →
 * "Disable actions"), pushes and pull requests create no workflow runs and no
 * check runs, and manually dispatched runs stay `queued` with zero jobs
 * forever. A CI wait loop that does not know this waits until its timeout.
 *
 * Signals, strongest first:
 *  1. `GET /repos/{o}/{r}/actions/permissions` → `{ enabled: false }`. Needs
 *     admin access; everyone else gets 403.
 *  2. `GET /repos/{o}/{r}` → `has_actions === false`. GitHub usually returns
 *     `null` here even when Actions is enabled, so only `false` counts.
 *  3. Public repositories only, plain HTTPS without credentials:
 *     - `https://github.com/{o}/{r}/actions` answers 404 when Actions is off;
 *     - the repository page has no `data-tab-item="actions"` tab (while the
 *       `code` tab proves the page rendered);
 *     - the `html_url` of a queued run answers 404.
 *  Anything inconclusive is `unknown`: callers then keep their existing
 *  bounded waits instead of stopping.
 *
 * The REST endpoint `GET /actions/workflows` is not a signal: it keeps
 * reporting `state: "active"` for every workflow after Actions is disabled.
 */

const CACHE_TTL_MS = 5 * 60 * 1000;
// An inconclusive answer is retried sooner: the next poll may get through.
const UNKNOWN_CACHE_TTL_MS = 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10 * 1000;

export const ACTIONS_STATES = Object.freeze({ ENABLED: 'enabled', DISABLED: 'disabled', UNKNOWN: 'unknown' });

const defaultCache = new Map();

/** Test hook: forget cached probe results. */
export const clearActionsAvailabilityCache = () => defaultCache.clear();

const httpStatusFromError = error => {
  const text = `${error?.stderr || ''}\n${error?.stdout || ''}\n${error?.message || ''}`;
  const match = text.match(/HTTP (\d{3})/);
  return match ? Number(match[1]) : null;
};

/**
 * Default `gh api` caller: `{ ok, status, data }`, never throws.
 * Loaded lazily so the pure parts of this module need no child_process.
 */
export const defaultGhApi = async path => {
  const [{ promisify }, { execFile }, { ghWithRateLimitRetry }, { githubLimits }] = await Promise.all([import('util'), import('child_process'), import('../rate-limit.mjs'), import('../../config/config.mjs')]);
  const execFileAsync = routeRunner(promisify(execFile));
  try {
    const { stdout } = await ghWithRateLimitRetry(() => execFileAsync('gh', ['api', path], { timeout: githubLimits.execTimeoutMs, maxBuffer: 16 * 1024 * 1024 }), { label: `gh api ${path.split('/').slice(-2).join('/')}` });
    return { ok: true, status: 200, data: stdout ? JSON.parse(stdout) : null };
  } catch (error) {
    return { ok: false, status: httpStatusFromError(error), error: error?.message || String(error) };
  }
};

const fetchStatus = async (fetchImpl, url, timeoutMs, { withBody = false } = {}) => {
  if (typeof fetchImpl !== 'function') return { status: null, error: 'fetch unavailable' };
  try {
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;
    return await fetchWithRetry(
      url,
      { method: 'GET', redirect: 'follow', signal, headers: { 'User-Agent': 'hive-mind-ci-probe', Accept: 'text/html' } },
      {
        fetchImpl,
        read: async response => {
          const body = withBody && response.status === 200 ? await response.text() : null;
          return { status: response.status, body };
        },
      }
    );
  } catch (error) {
    return { status: null, error: error?.message || String(error) };
  }
};

/**
 * Probe the public web UI of a repository. Pure apart from `fetchImpl`.
 *
 * @returns {Promise<{ state: string, source: string|null, evidence: string[] }>}
 */
export const probePublicActionsPages = async ({ owner, repo, runs = [], fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) => {
  const evidence = [];
  const base = hostingRepositoryUrl(owner, repo);
  const page = await fetchStatus(fetchImpl, base, timeoutMs, { withBody: true });
  evidence.push(`GET ${base} → ${page.status ?? page.error}`);
  if (page.status !== 200) return { state: ACTIONS_STATES.UNKNOWN, source: null, evidence };

  const actionsPage = await fetchStatus(fetchImpl, `${base}/actions`, timeoutMs);
  evidence.push(`GET ${base}/actions → ${actionsPage.status ?? actionsPage.error}`);
  if (actionsPage.status === 404) return { state: ACTIONS_STATES.DISABLED, source: 'actions-page-404', evidence };

  const body = page.body || '';
  const tabsRendered = body.includes('data-tab-item="code"');
  const hasActionsTab = body.includes('data-tab-item="actions"');
  if (tabsRendered) evidence.push(`repository page ${hasActionsTab ? 'shows' : 'has no'} Actions tab`);

  const queuedRun = (runs || []).find(run => run?.html_url && run?.status !== 'completed');
  if (queuedRun) {
    const runPage = await fetchStatus(fetchImpl, queuedRun.html_url, timeoutMs);
    evidence.push(`GET ${queuedRun.html_url} → ${runPage.status ?? runPage.error}`);
    if (runPage.status === 404) return { state: ACTIONS_STATES.DISABLED, source: 'run-page-404', evidence };
  }

  // The public tab and even historical run pages remain accessible to a
  // viewer whose token cannot read the current permission setting.
  if (actionsPage.status === 200) return { state: ACTIONS_STATES.UNKNOWN, source: 'actions-page-200', evidence };
  // The /actions page did not answer (network error, rate limit); a missing tab is then the best signal.
  if (tabsRendered && !hasActionsTab) return { state: ACTIONS_STATES.DISABLED, source: 'no-actions-tab', evidence };
  return { state: ACTIONS_STATES.UNKNOWN, source: null, evidence };
};

/**
 * Decide whether GitHub Actions is enabled for `owner/repo`.
 *
 * @param {Object} params
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {Array} [params.runs] - workflow runs of the HEAD commit; a queued one is probed through its html_url
 * @param {Function} [params.ghApi] - `(path) => Promise<{ ok, status, data }>`
 * @param {Function} [params.fetchImpl] - WHATWG fetch
 * @param {number} [params.timeoutMs]
 * @param {Map} [params.cache] - pass `null` to disable caching
 * @param {Function} [params.now]
 * @param {Function} [params.log] - verbose logger
 * @returns {Promise<{ state: 'enabled'|'disabled'|'unknown', source: string|null, evidence: string[] }>}
 */
export const probeActionsAvailability = async ({ owner, repo, runs = [], ghApi = defaultGhApi, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, cache = defaultCache, now = Date.now, log = null } = {}) => {
  if (currentHost().name !== 'github') {
    // GitHub's public Actions pages cannot diagnose another provider.
    const pipelines = await ghApi(`repos/${owner}/${repo}/actions/runs`);
    return { state: pipelines?.ok ? ACTIONS_STATES.ENABLED : ACTIONS_STATES.UNKNOWN, source: 'pipelines', evidence: [`Pipelines: ${pipelines?.status || 'unknown'}`] };
  }
  const key = `${owner}/${repo}`.toLowerCase();
  const cached = cache?.get(key);
  if (cached && now() - cached.at < (cached.result.state === ACTIONS_STATES.UNKNOWN ? UNKNOWN_CACHE_TTL_MS : CACHE_TTL_MS)) return cached.result;

  const evidence = [];
  const finish = result => {
    // Public-page results may depend on an individual run on the old head.
    if (cache && ['actions-permissions', 'has-actions'].includes(result.source)) cache.set(key, { at: now(), result });
    if (log) log(`GitHub Actions availability for ${owner}/${repo}: ${result.state}${result.source ? ` (${result.source})` : ''}; ${result.evidence.join('; ')}`);
    return result;
  };

  const permissions = await ghApi(`repos/${owner}/${repo}/actions/permissions`);
  if (permissions?.ok && permissions.data && typeof permissions.data.enabled === 'boolean') {
    evidence.push(`actions/permissions → enabled=${permissions.data.enabled}`);
    return finish({ state: permissions.data.enabled ? ACTIONS_STATES.ENABLED : ACTIONS_STATES.DISABLED, source: 'actions-permissions', evidence });
  }
  evidence.push(`actions/permissions → ${permissions?.status ?? 'error'}`);

  const repository = await ghApi(`repos/${owner}/${repo}`);
  if (repository?.ok && repository.data) {
    if (repository.data.has_actions === false) {
      evidence.push('repository has_actions=false');
      return finish({ state: ACTIONS_STATES.DISABLED, source: 'has-actions', evidence });
    }
    if (repository.data.private === true || (repository.data.visibility && repository.data.visibility !== 'public')) {
      evidence.push('private repository: web pages cannot be probed');
      return finish({ state: ACTIONS_STATES.UNKNOWN, source: null, evidence });
    }
  }

  const pages = await probePublicActionsPages({ owner, repo, runs, fetchImpl, timeoutMs });
  return finish({ ...pages, evidence: [...evidence, ...pages.evidence] });
};

export default { ACTIONS_STATES, probeActionsAvailability, probePublicActionsPages, clearActionsAvailabilityCache, defaultGhApi };
