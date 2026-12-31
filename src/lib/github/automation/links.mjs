import { fetchJsonWithRetry } from '../../network/retry.mjs';

const verbose = process.env.RECHECK_VERBOSE === 'true';

/**
 * Map a github.com blob/tree page to its REST contents endpoint. The API is
 * authoritative, authenticated with GITHUB_TOKEN and not subject to the
 * anonymous HTML-page throttle that produces the 503s. Refs containing '/'
 * cannot be split unambiguously and are left to the HTTP re-check.
 * @param {string} url
 * @returns {string|null}
 */
export function githubContentsApiUrl(url) {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:blob|tree)\/([^/#?]+)\/?([^#?]*)/.exec(url);
  if (!match) return null;
  const [, owner, repo, ref, filePath] = match;
  return `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}?ref=${encodeURIComponent(ref)}`;
}

/**
 * Map a GitHub page to the REST endpoint that proves it exists. Besides
 * blob/tree pages, gist.github.com throttles runner IPs the same way: on
 * PR #4150 (run 45647110409, issue #4149) a public gist answered 503 to lychee
 * and to every re-check for a minute, while the gists API answered 200.
 * @param {string} url
 * @returns {string|null}
 */
export function githubApiUrl(url) {
  const contents = githubContentsApiUrl(url);
  if (contents) return contents;
  const gist = /^https:\/\/gist\.github\.com\/(?:[^/#?]+\/)?([0-9a-f]{20,40})(?:[/#?]|$)/i.exec(url);
  if (gist) return `https://api.github.com/gists/${gist[1]}`;
  const issue = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:issues|pull)\/(\d+)(?:[/#?]|$)/.exec(url);
  if (issue) return `https://api.github.com/repos/${issue[1]}/${issue[2]}/issues/${issue[3]}`;
  const commit = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/commit\/([0-9a-f]{7,40})(?:[/#?]|$)/i.exec(url);
  if (commit) return `https://api.github.com/repos/${commit[1]}/${commit[2]}/commits/${commit[3]}`;
  return null;
}

function matchesTarget(url, data) {
  if (!data || data.error || data.errors || data.message) return false;
  const { hostname, pathname } = new URL(url);
  const [, owner, repo, type, ref, ...parts] = pathname.split('/');
  if (hostname === 'gist.github.com') {
    const path = pathname.replace(/\/$/, '');
    return data.id === path.split('/').at(-1) && (path === '/' + data.id || data.html_url === 'https://gist.github.com' + path);
  }
  const base = 'https://github.com/' + owner + '/' + repo + '/';
  if (type === 'issues' || type === 'pull') {
    if (data.number !== Number(ref)) return false;
    const isPull = data.pull_request?.html_url === base + 'pull/' + ref;
    return (type === 'issues' || isPull) && data.html_url === base + (isPull ? 'pull/' : 'issues/') + ref;
  }
  if (type === 'commit') return /^[a-f0-9]{40}$/.test(data.sha) && data.sha.startsWith(ref.toLowerCase()) && data.html_url === base + 'commit/' + data.sha;
  const file = decodeURIComponent(parts.join('/')).replace(/\/$/, '');
  const itemMatches = (item, path) => item?.path === path && /^[a-f0-9]{40}$/.test(item.sha) && typeof item.html_url === 'string' && decodeURIComponent(item.html_url) === base + (item.type === 'dir' ? 'tree' : 'blob') + '/' + decodeURIComponent(ref) + '/' + path;
  if (type === 'blob') return data.type !== 'dir' && itemMatches(data, file);
  if (type !== 'tree' || !Array.isArray(data) || !data.length) return false;
  return data.every(item => typeof item?.path === 'string' && item.path.split('/').slice(0, -1).join('/') === file && itemMatches(item, item.path));
}

/**
 * Ask the GitHub REST API whether a GitHub page's target exists.
 * @param {string} url
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<boolean>}
 */
export async function existsViaGithubApi(url, fetchImpl = fetch) {
  const apiUrl = githubApiUrl(url);
  if (!apiUrl) return false;
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'broken-link-recheck/1.0' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  try {
    const { response, data } = await fetchJsonWithRetry(apiUrl, { headers, redirect: 'error', signal: AbortSignal.timeout(30000) }, { fetchImpl });
    if (verbose) console.log(`  GitHub API status: ${response.status}`);
    return response.status === 200 && matchesTarget(url, data);
  } catch (error) {
    if (verbose) console.log(`  GitHub API verification failed: ${error.name}`);
    return false;
  }
}
