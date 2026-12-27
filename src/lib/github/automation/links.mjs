import { fetchWithRetry } from '../../network/retry.mjs';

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
    const response = await fetchWithRetry(apiUrl, { headers, signal: AbortSignal.timeout(30000) }, { fetchImpl });
    if (verbose) console.log(`  GitHub API ${apiUrl}: ${response.status}`);
    return response.ok;
  } catch (error) {
    if (verbose) console.log(`  GitHub API ${apiUrl}: ${error.message}`);
    return false;
  }
}
