import { parseCloudUrl, validItemNumber } from '../../git-hosting/hosts.mjs';
import { pullUrlFor } from '../../git-hosting/context.mjs';
import { reportError } from '../../telemetry/sentry.mjs';
import { addGitHubUrlInputLocation } from './url-diagnostics.mjs';
import { describeHiddenCharacters, repairGitHubPathParts, repairGitHubUrlText, revealHiddenCharacters, traceUrlRecovery } from './url-recovery.mjs';

/**
 * Attach the issue #2194 recovery diagnostics to a parse result.
 *
 * `original` is always present so a caller can show the user what they actually
 * sent; `hidden`/`revealed` only appear when there was something invisible to
 * reveal, keeping the common result small.
 *
 * @param {Object} result - The result object to annotate (mutated and returned).
 * @param {string} original - The URL exactly as it was passed in.
 * @param {Array<{code: string, message: string, notable: boolean}>} repairs
 * @param {Array<{escape: string, name: string}>} hidden
 * @returns {Object} The same result object.
 */
function withRecoveryDiagnostics(result, original, repairs, hidden) {
  result.original = original;
  result.repairs = repairs;
  result.recovered = repairs.length > 0;
  if (hidden.length > 0) {
    result.hidden = hidden;
    result.revealed = revealHiddenCharacters(original);
  }
  return addGitHubUrlInputLocation(result, original);
}

/**
 * Universal GitHub URL parser that handles various formats
 * @param {string} url - The GitHub URL to parse
 * @param {Object} [options] - Parsing options
 * @param {boolean} [options.recover=true] - Repair recoverable damage (invisible
 *   Unicode, wrappers, look-alike punctuation, `/pulls/30` for `/pull/30`, …)
 *   before parsing. Pass `false` to see the URL exactly as it was typed.
 * @returns {Object} Parsed URL information including:
 *   - valid: boolean indicating if the URL is valid
 *   - normalized: the normalized URL (https://github.com/...), query/fragment kept
 *   - canonical: the URL the bot actually interprets (no query string, no #fragment)
 *   - type: 'user', 'repo', 'issue', 'pull', 'gist', 'actions', etc.
 *   - owner: repository owner/organization
 *   - repo: repository name (if applicable)
 *   - number: issue/PR number (if applicable)
 *   - path: additional path components
 *   - error: error message if invalid
 *   - inputLocation/inputHint: offending URL part, character offsets and a readable hint
 *   - suggestion: likely syntax correction, without changing the parsed target
 *   - original: the URL exactly as it was passed in
 *   - repairs: the list of repairs recovery had to apply (issue #2194)
 *   - recovered: true when at least one repair was applied
 *   - hidden/revealed: codepoint diagnostics, present only when the input carried
 *     invisible or look-alike characters
 */
export function parseGitHubUrl(url, options = {}) {
  if (!url || typeof url !== 'string') {
    return {
      valid: false,
      error: 'Invalid input: URL must be a non-empty string',
    };
  }
  const { recover = true } = options;
  // Issue #2194: a URL that renders correctly on screen can still be broken —
  // `…/pulls/30` previews as a healthy page, a zero-width space is unprintable by
  // definition. Repair what can be repaired first, and keep a record of it, so the
  // user is told what was interpreted instead of being told "invalid URL".
  const hidden = describeHiddenCharacters(url);
  let repairs = [];
  // Trim whitespace and remove trailing slashes
  let normalizedUrl = stripTrailingSlashes(url.trim());
  if (recover) {
    const repaired = repairGitHubUrlText(normalizedUrl);
    repairs = repaired.repairs;
    if (repaired.rejection) {
      traceUrlRecovery('rejected', { original: url, error: repaired.rejection, repairs, hidden });
      return withRecoveryDiagnostics({ valid: false, error: repaired.rejection }, url, repairs, hidden);
    }
    normalizedUrl = stripTrailingSlashes(repaired.text);
    if (repairs.length > 0) traceUrlRecovery('repaired-text', { original: url, repaired: normalizedUrl, repairs, hidden });
  }
  // Check if this looks like a valid GitHub-related input Reject clearly invalid inputs (spaces in the URL, special chars at the start, etc.)
  if (/\s/.test(normalizedUrl) || /^[!@#$%^&*()[\]{}|\\:;"'<>,?`~]/.test(normalizedUrl)) {
    return withRecoveryDiagnostics({ valid: false, error: 'Invalid GitHub URL format' }, url, repairs, hidden);
  }
  // Handle protocol normalization
  if (!normalizedUrl.startsWith('http://') && !normalizedUrl.startsWith('https://')) {
    // Check if it starts with github.com
    if (normalizedUrl.startsWith('github.com/')) {
      normalizedUrl = 'https://' + normalizedUrl;
    } else if (!/github\.com/.test(normalizedUrl)) {
      // Assume it's a shorthand format (owner, owner/repo, owner/repo/issues/123, etc.)
      normalizedUrl = 'https://github.com/' + normalizedUrl;
    } else {
      // Has github.com somewhere but not at the start - likely malformed
      return withRecoveryDiagnostics({ valid: false, error: 'Invalid GitHub URL format' }, url, repairs, hidden);
    }
  }
  // Convert http to https
  if (normalizedUrl.startsWith('http://')) {
    normalizedUrl = normalizedUrl.replace(/^http:\/\//, 'https://');
  }
  // Check for backslashes in the URL path (excluding query params and hash) According to RFC 3986, backslash is not a valid character in URL paths
  const urlBeforeQueryAndHash = normalizedUrl.split('?')[0].split('#')[0];
  if (urlBeforeQueryAndHash.includes('\\')) {
    // Generate suggested URL by replacing backslashes with forward slashes
    const suggestedUrl = urlBeforeQueryAndHash.replace(/\\/g, '/');
    const urlAfterPath = normalizedUrl.substring(urlBeforeQueryAndHash.length);
    return withRecoveryDiagnostics(
      {
        valid: false,
        error: 'Invalid character in URL: backslash (\\) is not allowed in URL paths',
        suggestion: suggestedUrl + urlAfterPath,
      },
      url,
      repairs,
      hidden
    );
  }
  // Parse the URL
  let urlObj;
  try {
    urlObj = new globalThis.URL(normalizedUrl);
  } catch (e) {
    if (global.verboseMode) {
      reportError(e, {
        context: 'lib/github/index.mjs - URL parsing',
        level: 'debug',
        inputLength: normalizedUrl.length,
      });
    }
    return withRecoveryDiagnostics({ valid: false, error: 'Invalid URL format' }, url, repairs, hidden);
  }
  // Ensure it's a GitHub URL
  if (urlObj.hostname !== 'github.com' && urlObj.hostname !== 'www.github.com') {
    return withRecoveryDiagnostics({ valid: false, error: 'Not a GitHub URL' }, url, repairs, hidden);
  }
  // Normalize hostname
  if (urlObj.hostname === 'www.github.com') {
    normalizedUrl = normalizedUrl.replace('www.github.com', 'github.com');
    urlObj = new globalThis.URL(normalizedUrl);
  }
  // Parse the pathname
  let pathParts = urlObj.pathname.split('/').filter(p => p);
  // Issue #2194: `/owner/repo/pulls/30` carries every byte needed to address pull
  // request 30 — restore it rather than reporting the pull request list page.
  if (recover) {
    const pathRepair = repairGitHubPathParts(pathParts);
    if (pathRepair.repairs.length > 0) {
      repairs = repairs.concat(pathRepair.repairs);
      pathParts = pathRepair.parts;
      urlObj.pathname = `/${pathParts.join('/')}`;
      normalizedUrl = urlObj.toString().replace(/\/+$/, '');
      traceUrlRecovery('repaired-path', { original: url, repaired: normalizedUrl, repairs, hidden });
    }
  }
  // Handle different GitHub URL patterns
  const result = {
    valid: true,
    normalized: normalizedUrl,
    // Issue #2166: `normalized` keeps whatever query string or fragment the user
    // pasted (`…/pull/18#issuecomment-5370631063`), but nothing downstream reads
    // it — the bot resolves the target from owner/repo/number alone. Echoing the
    // fragment back therefore claims an interpretation that never happened, so
    // `canonical` is the URL the bot actually acted on and is what gets shown,
    // queued and matched against.
    canonical: `https://github.com${urlObj.pathname.replace(/\/+$/, '')}`,
    hostname: 'github.com',
    protocol: 'https',
    path: urlObj.pathname,
  };
  withRecoveryDiagnostics(result, url, repairs, hidden);
  // No path - just github.com
  if (pathParts.length === 0) {
    result.type = 'home';
    return result;
  }
  // User/Organization page: /owner
  if (pathParts.length === 1) {
    result.type = 'user';
    result.owner = pathParts[0];
    return result;
  }
  // Set owner for all other cases
  result.owner = pathParts[0];
  // Repository page: /owner/repo
  if (pathParts.length === 2) {
    result.type = 'repo';
    result.repo = pathParts[1];
    return result;
  }
  // Set repo for paths with 3+ parts
  result.repo = pathParts[1];
  // Handle specific GitHub paths
  const thirdPart = pathParts[2];
  if (['issues', 'pull'].includes(thirdPart) && pathParts.length === 4 && /^\d+$/.test(pathParts[3]) && !validItemNumber(pathParts[3])) {
    return withRecoveryDiagnostics({ valid: false, error: 'Expected a positive safe issue or pull request number' }, url, repairs, hidden);
  }
  switch (thirdPart) {
    case 'issues':
      if (pathParts.length === 3) {
        // /owner/repo/issues - issues list
        result.type = 'issues_list';
      } else if (pathParts.length === 4 && /^\d+$/.test(pathParts[3])) {
        // /owner/repo/issues/123 - specific issue
        result.type = 'issue';
        result.number = parseInt(pathParts[3]);
      } else {
        result.type = 'issues_page';
        result.subpath = pathParts.slice(3).join('/');
      }
      break;
    case 'pull':
      if (pathParts.length === 4 && /^\d+$/.test(pathParts[3])) {
        // /owner/repo/pull/456 - specific PR
        result.type = 'pull';
        result.number = parseInt(pathParts[3]);
      } else {
        result.type = 'pull_page';
        result.subpath = pathParts.slice(3).join('/');
      }
      break;
    case 'pulls':
      // /owner/repo/pulls - PR list
      result.type = 'pulls_list';
      if (pathParts.length > 3) {
        result.subpath = pathParts.slice(3).join('/');
      }
      break;
    case 'actions':
      // /owner/repo/actions - GitHub Actions
      result.type = 'actions';
      if (pathParts.length > 3) {
        result.subpath = pathParts.slice(3).join('/');
        if (pathParts[3] === 'runs' && pathParts[4] && /^\d+$/.test(pathParts[4])) {
          result.type = 'action_run';
          result.runId = parseInt(pathParts[4]);
        }
      }
      break;
    case 'releases':
      // /owner/repo/releases
      result.type = 'releases';
      if (pathParts.length > 3) {
        result.subpath = pathParts.slice(3).join('/');
        if (pathParts[3] === 'tag' && pathParts[4]) {
          result.type = 'release';
          result.tag = pathParts[4];
        }
      }
      break;
    case 'tree':
    case 'blob':
      // /owner/repo/tree/branch or /owner/repo/blob/branch/file
      result.type = thirdPart === 'tree' ? 'tree' : 'file';
      if (pathParts.length > 3) {
        result.branch = pathParts[3];
        if (pathParts.length > 4) {
          result.filepath = pathParts.slice(4).join('/');
        }
      }
      break;
    case 'commit':
    case 'commits':
      // /owner/repo/commit/sha or /owner/repo/commits/branch
      result.type = thirdPart === 'commit' ? 'commit' : 'commits';
      if (pathParts.length > 3) {
        result.ref = pathParts[3]; // Could be SHA or branch
      }
      break;
    case 'compare':
      // /owner/repo/compare/base...head
      result.type = 'compare';
      if (pathParts.length > 3) {
        result.comparison = pathParts[3];
      }
      break;
    case 'wiki':
      // /owner/repo/wiki
      result.type = 'wiki';
      if (pathParts.length > 3) {
        result.subpath = pathParts.slice(3).join('/');
      }
      break;
    case 'settings':
      // /owner/repo/settings
      result.type = 'settings';
      if (pathParts.length > 3) {
        result.subpath = pathParts.slice(3).join('/');
      }
      break;
    case 'projects':
      // /owner/repo/projects or /owner/repo/projects/1
      result.type = 'projects';
      if (pathParts.length > 3 && /^\d+$/.test(pathParts[3])) {
        result.type = 'project';
        result.projectNumber = parseInt(pathParts[3]);
      }
      break;
    default:
      // Unknown path structure but still valid GitHub URL
      result.type = 'other';
      result.subpath = pathParts.slice(2).join('/');
  }
  return addGitHubUrlInputLocation(result, url);
}
/**
 * Normalize a GitHub URL to standard https://github.com format
 * This is a convenience function that uses parseGitHubUrl
 * @param {string} url - The URL to normalize
 * @returns {string|null} The normalized URL or null if invalid
 */
export function normalizeGitHubUrl(url) {
  const parsed = parseCloudUrl(url) ?? parseGitHubUrl(url);
  return parsed.valid ? parsed.normalized : null;
}

/**
 * Reduce a GitHub URL to the part the tooling actually interprets: no query
 * string, no `#issuecomment-…` fragment, no trailing slash.
 *
 * Used wherever a URL is echoed back to a user, stored as a queue key, or
 * compared against another URL, so that a link copied from a comment and the
 * same link copied from the address bar name one and the same task (issue #2166).
 *
 * @param {string} url
 * @returns {string} The canonical URL, or the trimmed input when it cannot be parsed.
 */
export function canonicalizeGitHubUrl(url) {
  if (!url || typeof url !== 'string') return url;
  const parsed = parseCloudUrl(url) ?? parseGitHubUrl(url);
  return parsed.valid && parsed.canonical ? parsed.canonical : url.trim();
}

/** Build the canonical web URL for a pull request already identified by GitHub. */
export function buildGitHubPullRequestUrl({ owner, repo, number } = {}) {
  if (!owner || !repo || !validItemNumber(number)) {
    // Issue #2170: the bare message left no way to tell which of the three
    // parts was missing from a stack trace alone, so name the received values.
    throw new TypeError(`A GitHub pull request URL requires owner, repo, and a positive integer number (received owner=${describeUrlPart(owner)}, repo=${describeUrlPart(repo)}, number=${describeUrlPart(number)})`);
  }
  return pullUrlFor(owner, repo, Number(number));
}

/** Render a value for the diagnostic above without hiding null/undefined/''. */
function describeUrlPart(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return JSON.stringify(value);
  return String(value);
}

/**
 * Build a pull request URL when the pull request is already identified, and
 * return `null` when it is not (for example, `--auto-continue` resumed a
 * leftover branch whose pull request has not been created yet).
 *
 * Callers that legitimately run before a pull request exists must use this
 * instead of `buildGitHubPullRequestUrl`, whose throw aborts the whole run.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2170
 * @param {{owner?: string, repo?: string, number?: number|string|null}} [params]
 * @returns {string|null}
 */
export function buildGitHubPullRequestUrlOrNull(params = {}) {
  try {
    return buildGitHubPullRequestUrl(params);
  } catch {
    return null;
  }
}
/**
 * Check if a URL is a valid GitHub URL of a specific type
 * @param {string} url - The URL to check
 * @param {string|Array} types - The type(s) to check for ('issue', 'pull', 'repo', etc.)
 * @returns {boolean} True if the URL matches the specified type(s)
 */
export function isGitHubUrlType(url, types) {
  const parsed = parseCloudUrl(url) ?? parseGitHubUrl(url);
  if (!parsed.valid) return false;
  const typeArray = Array.isArray(types) ? types : [types];
  return typeArray.includes(parsed.type);
}

function stripTrailingSlashes(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] === '/') end--;
  return text.slice(0, end);
}
