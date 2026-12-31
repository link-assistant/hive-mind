import { ghJson, runLinkGh } from './issue-link-verification.mjs';
import { parseSessionPull } from '../pulls/session-own-pr.mjs';
import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { validItemNumber, validPath } from '../../git-hosting/hosts.mjs';
// Native issue ancestry is independent of a PR's GitHub closing references.
import { MAX_SUB_ISSUE_DEPTH, parseIssueRef } from '../hive/issue-relations.mjs';

export const ISSUE_ANCESTOR_FIELDS = Array.from({ length: MAX_SUB_ISSUE_DEPTH }).reduce(fields => `parent { url ${fields} }`, '');

export function getIssueAncestorUrls(issue) {
  const urls = [];
  const seen = new Set(issue?.url ? [issue.url.toLowerCase()] : []);
  for (let parent = issue?.parent; parent?.url && urls.length < MAX_SUB_ISSUE_DEPTH; parent = parent.parent) {
    const key = parent.url.toLowerCase();
    if (seen.has(key)) break;
    seen.add(key);
    urls.push(parent.url);
  }
  return urls;
}

/** Cached, bounded native-parent and PR-head lookups for the REST timeline fallback. */
export function createRestIssueOwnershipFetcher({ execGhWithRetry, log, run = runLinkGh, strict = false }) {
  const parents = new Map();
  const pullRequests = new Map();
  const read = async endpoint => {
    try {
      if (!execGhWithRetry) return await ghJson(run, ['api', endpoint]);
      const { stdout } = await execGhWithRetry(`gh api ${endpoint}`, { execOptions: { encoding: 'utf8', env: process.env }, label: 'issue PR ownership' });
      return JSON.parse(stdout);
    } catch (error) {
      if (strict && !(endpoint.endsWith('/parent') && /HTTP 404/.test(error.message))) throw error;
      await log(`      ℹ️  Could not read ${endpoint}: ${sanitizeCredentialText(error.message)}`, { verbose: true });
      return null;
    }
  };
  return {
    async getAncestors(owner, repo, number) {
      if (!validPath(owner) || owner.includes('/') || !validPath(repo) || repo.includes('/') || !validItemNumber(number)) throw new Error('Invalid GitHub issue identity');
      const urls = [];
      const seen = new Set();
      let ref = { owner, repo, number };
      for (let depth = 0; depth < MAX_SUB_ISSUE_DEPTH; depth++) {
        const endpoint = `repos/${ref.owner}/${ref.repo}/issues/${ref.number}/parent`;
        if (seen.has(endpoint)) break;
        seen.add(endpoint);
        if (!parents.has(endpoint)) parents.set(endpoint, read(endpoint));
        const parent = await parents.get(endpoint);
        ref = parseIssueRef(parent?.html_url);
        if (!ref?.url.startsWith('https://github.com/')) {
          if (strict && parent !== null) throw new Error('Invalid parent identity');
          break;
        }
        if (seen.has(`repos/${ref.owner}/${ref.repo}/issues/${ref.number}/parent`)) break;
        urls.push(ref.url);
      }
      return urls;
    },
    async getPullRequestSource(pr) {
      const source = parseSessionPull(pr.url);
      if (source?.provider !== 'github' || source.number !== pr.number) {
        if (strict) throw new Error('Invalid PR source');
        return pr;
      }
      const endpoint = 'repos/' + source.owner + '/' + source.repo + '/pulls/' + source.number;
      if (!pullRequests.has(endpoint)) pullRequests.set(endpoint, read(endpoint));
      const details = await pullRequests.get(endpoint);
      if (strict && (details?.html_url?.toLowerCase() !== pr.url.toLowerCase() || details?.number !== pr.number || !details?.head?.ref)) throw new Error('Unverified PR branch');
      return { ...pr, headRefName: details?.head?.ref || pr.headRefName };
    },
  };
}
