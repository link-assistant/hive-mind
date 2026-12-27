import { issueParts } from '../../git-hosting/urls.mjs';
import { issueUrlFor, withTarget } from '../../git-hosting/context.mjs';
import { extractClosingIssueReferences } from '../linking.mjs';
import { resolvePullRequestPrimaryIssue } from './issue-link-verification.mjs';

// A branch can help solve recover a deleted link, but it does not prove a
// relationship to display. Prefer a local closing reference, then a foreign one.
// undefined means lookup failed; null means a readable PR had no closing link.
export async function pullRequestIssueUrl(context, data) {
  const { owner, repo } = context;
  if (typeof data?.body !== 'string') return undefined;
  return withTarget(context, async () => {
    const refs = extractClosingIssueReferences(data.body);
    const targets = new Set(refs.map(r => [(r.owner || owner).toLowerCase(), (r.repo || repo).toLowerCase(), r.number].join('/')));
    if (targets.size > 1 || (!targets.size && data.closingIssuesReferences?.length > 1)) return undefined;
    const number = await resolvePullRequestPrimaryIssue({ owner, repo, body: data.body });
    if (number) return issueUrlFor(owner, repo, number);
    const foreign = extractClosingIssueReferences(data.body).find(ref => ref.owner && ref.repo);
    if (foreign) return issueUrlFor(foreign.owner, foreign.repo, foreign.number);
    // GitHub also exposes issues linked through the Development sidebar.
    if (!data.closingIssuesReferences?.length) return null;
    const linked = issueParts(data.closingIssuesReferences[0]?.url);
    return linked?.normalized;
  });
}

export async function lookupPullRequestIssue(context) {
  try {
    const { ghPrView } = await import('../index.mjs');
    const { owner, repo, number } = context;
    const result = await withTarget(context, () => ghPrView({ owner, repo, prNumber: number, jsonFields: !context.provider || context.provider === 'github' ? 'body,closingIssuesReferences' : 'body', signal: AbortSignal.timeout(2500) }));
    if (result.code === 0) return await pullRequestIssueUrl(context, result.data);
  } catch {
    // Preserve the last confirmed link during a transient outage.
  }
  return undefined;
}
