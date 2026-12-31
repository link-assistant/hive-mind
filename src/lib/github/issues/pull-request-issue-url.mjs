import { issueParts } from '../../git-hosting/urls.mjs';
import { issueUrlFor, withTarget } from '../../git-hosting/context.mjs';
import { extractClosingIssueReferences } from '../linking.mjs';
import { fetchClosingIssueReferences, isIssueTarget, isPullRequestSelf, issueKey, runLinkGh } from './issue-link-verification.mjs';

// undefined preserves the last confirmed identity on ambiguity or a failed
// read. Only a complete, empty read can remove an existing link.
export async function pullRequestIssueUrl(context, data, run) {
  const { owner, repo, number: prNumber, provider = 'github' } = context;
  return withTarget(context, async () => {
    const targets = new Map();
    if (data?.closingIssuesReferences !== undefined && !Array.isArray(data.closingIssuesReferences)) return undefined;
    for (const ref of data?.closingIssuesReferences ?? []) {
      const issue = issueParts(ref?.url);
      if (!issue || (issue.provider || 'github') !== provider) return undefined;
      if (!isPullRequestSelf(issue, { owner, repo, prNumber })) targets.set(issueKey(issue), issue.canonical);
    }
    if (targets.size) return targets.size === 1 ? targets.values().next().value : undefined;
    if (typeof data?.body !== 'string') return undefined;
    // Non-default branches may lack native closing links. Confirm every
    // candidate via the issue endpoint before displaying it.
    for (const ref of extractClosingIssueReferences(data.body)) {
      const target = { owner: ref.owner || owner, repo: ref.repo || repo, number: Number(ref.number) };
      if (isPullRequestSelf(target, { owner, repo, prNumber })) continue;
      if (!run) return undefined;
      if (await isIssueTarget(target, run)) targets.set(issueKey(target), issueUrlFor(target.owner, target.repo, target.number));
    }
    return targets.size > 1 ? undefined : (targets.values().next().value ?? null);
  });
}

export async function lookupPullRequestIssue(context, data, run = runLinkGh) {
  try {
    return await withTarget(context, async () => {
      const { owner, repo, number: prNumber } = context;
      const keys = await fetchClosingIssueReferences({ owner, repo, prNumber, run });
      const closingIssuesReferences = keys.map(key => {
        const [, group, project, number] = /^(.+)\/([^/]+)#(\d+)$/.exec(key);
        return { url: issueUrlFor(group, project, Number(number)) };
      });
      if (!keys.length && !data) {
        const { ghPrView } = await import('../index.mjs');
        const result = await ghPrView({ owner, repo, prNumber, jsonFields: 'body', signal: AbortSignal.timeout(2500) });
        if (result.code !== 0) return undefined;
        data = result.data;
      }
      return pullRequestIssueUrl(context, { body: data?.body, closingIssuesReferences }, run);
    });
  } catch {
    return undefined;
  }
}
