import { parseIssueBranchName } from '../issue-branch.mjs';
import { parseCloudUrl, validItemNumber, validPath } from '../../git-hosting/hosts.mjs';
import { currentHost, withTarget } from '../../git-hosting/context.mjs';
/**
 * The pull request that belongs to a session's own issue (#2891).
 *
 * GitHub links every PR whose description closes an issue, so a sub-issue is
 * also linked to its parent's plan PR (router#724 -> #721 on `issue-720-*` and
 * #749 on `issue-724-*`). Kill-recovery notices, completion links and log
 * attachments must use the session's own PR: the one on branch `issue-<n>-*`,
 * never one whose branch belongs to another issue.
 */
const PULL_URL_RE = /(?<![^\s(<"'\x60[])https:\/\/(?:github\.com|gitlab\.com|bitbucket\.org)\/[\w./-]+\/(?:pull|pull-requests|-\/merge_requests)\/[1-9]\d*(?=$|[\s?#),;>"'\x60\]]|[.](?=\s|$)|\/(?=[\s?#]|$))/gi;
const LABELED_PULL_URL_RE = new RegExp('PR URL:\\s+(' + PULL_URL_RE.source + ')', 'gi');
export function parseSessionPull(url) {
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) return null;
  const cloud = parseCloudUrl(url);
  if (cloud) return cloud.valid && cloud.type === 'pull' ? cloud : null;
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?(?:[?#]\S*)?$/i.exec(url);
  if (!match || !validPath(match[1]) || !validPath(match[2]) || !validItemNumber(match[3])) return null;
  return { owner: match[1], repo: match[2], provider: 'github', number: Number(match[3]) };
}

function ownUrl(url, ctx, number = null) {
  const target = parseSessionPull(url);
  const host = ctx?.provider || (ctx?.normalized ? parseCloudUrl(ctx.normalized)?.provider || 'github' : currentHost().name);
  if (!target || host !== target.provider || (number !== null && target.number !== number)) return null;
  const same = (a, b) => (host === 'github' ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (ctx?.owner && !same(target.owner, ctx.owner)) return null;
  if (ctx?.repo && !same(target.repo, ctx.repo)) return null;
  return url;
}

/** Issue number encoded in a solve branch name, or null for any other branch. */
export function branchIssueNumber(branch) {
  return Number(parseIssueBranchName(branch)?.issueNumber) || null;
}

/**
 * Pick the session's own PR from the PRs linked to its issue.
 * Order: branch `issue-<n>-*`; then a known non-issue branch; then a PR whose
 * branch is unknown (REST fallback). A PR on another issue's branch: never.
 *
 * @returns {Object|null} The selected PR, or null.
 */
export function selectSessionPullRequest(linkedPRs, issueNumber, { rejected = null } = {}) {
  const wanted = Number(issueNumber);
  const candidates = (linkedPRs || []).filter(pr => pr?.url);
  const owner = branch => branchIssueNumber(branch);
  for (const pr of candidates) if (pr.headRefName && owner(pr.headRefName) !== null && owner(pr.headRefName) !== wanted) rejected?.(pr);
  return candidates.find(pr => owner(pr.headRefName) === wanted) || candidates.find(pr => pr.headRefName && owner(pr.headRefName) === null) || candidates.find(pr => !pr.headRefName) || null;
}

/**
 * Default linked-PR lookup used by the session monitor.
 * @param {Object} ctx - `{owner, repo, number}` of the session's issue
 * @param {Object} [options]
 * @param {Function} [options.batchCheckPullRequestsForIssues] - Injected for tests
 * @param {Set<string>} [options.rejectedUrls] - Receives URLs of other issues' PRs
 */
export async function lookupSessionPullRequestUrl(ctx, { batchCheckPullRequestsForIssues = null, rejectedUrls = null, verbose = false } = {}) {
  const batchCheck = batchCheckPullRequestsForIssues || (await import('../index.mjs')).batchCheckPullRequestsForIssues;
  const provider = ctx.provider || (ctx.normalized ? parseCloudUrl(ctx.normalized)?.provider || 'github' : currentHost().name);
  if (!validItemNumber(ctx.number)) return null;
  const result = await withTarget({ provider }, () => batchCheck(ctx.owner, ctx.repo, [ctx.number]));
  const row = result?.[ctx.number];
  if (row?.error || !Array.isArray(row?.linkedPRs)) return null;
  const linkedPRs = row.linkedPRs.filter(pr => validItemNumber(pr?.number) && ownUrl(pr.url, { ...ctx, provider }, Number(pr.number)));
  const selected = selectSessionPullRequest(linkedPRs, ctx.number, {
    rejected: pr => {
      rejectedUrls?.add(pr.url);
      if (verbose) console.log(`[VERBOSE] Ignoring linked PR ${pr.url} for ${ctx.owner}/${ctx.repo}#${ctx.number}: its branch ${pr.headRefName} belongs to another issue (#2891)`);
    },
  });
  if (verbose && selected) console.log(`[VERBOSE] Found the session's own PR ${selected.url} (branch ${selected.headRefName || 'unknown'}) for issue ${ctx.owner}/${ctx.repo}#${ctx.number}`);
  return selected?.url || null;
}

/**
 * Session-log PR search, usable chunk by chunk: `onText` returns the PR URL
 * solve printed on a `PR URL:` line (which ends the scan); otherwise `result()`
 * gives the first same-repository PR URL not known to belong to another issue.
 */
export function createSessionPullRequestUrlScanner(ctx, { rejectedUrls = null } = {}) {
  const accept = url => (rejectedUrls?.has(url) ? null : ownUrl(url, ctx));
  let first = null;
  return {
    onText(text) {
      const value = String(text || '');
      for (const match of value.matchAll(LABELED_PULL_URL_RE)) {
        const url = accept(match[1]);
        if (url) return url;
      }
      if (!first) for (const match of value.matchAll(PULL_URL_RE)) if ((first = accept(match[0]))) break;
      return null;
    },
    result: () => first,
  };
}

/** {@link createSessionPullRequestUrlScanner} over one text. */
export function findSessionPullRequestUrlInText(text, ctx, options = {}) {
  const scanner = createSessionPullRequestUrlScanner(ctx, options);
  return scanner.onText(text) || scanner.result();
}

/**
 * The PR solve printed on a `PR URL:` line in `text`, restricted to the
 * session's repository, or null. Used while a session still runs (#3469),
 * when only that line identifies the session's own PR.
 */
export function findLabeledSessionPullRequestUrl(text, ctx) {
  return createSessionPullRequestUrlScanner(ctx).onText(text);
}
