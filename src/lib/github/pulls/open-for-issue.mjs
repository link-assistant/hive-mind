import { matchesIssuePattern } from '../issue-branch.mjs';
import { pullRequestClosesIssue } from '../linking.mjs';
import { QUIET_PROBE } from '../../runtime/quiet-probe.mjs';

// Without --search, gh paginates the repository connection, bypassing the
// search index delay, 1000-result cap and default-base linking restriction.
export async function openPullsForIssue({ $, owner, repo, issueNumber }) {
  const result = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(30000) })`gh pr list --repo ${owner}/${repo} --state open --json number,headRefName,state,body,url --limit 1000000`;
  const rows = result?.code === 0 && JSON.parse(result.stdout.toString());
  const incomplete = pr => {
    const state = pr?.state?.toUpperCase();
    if (!pr?.number || !['OPEN', 'MERGED', 'CLOSED'].includes(state)) return true;
    return state === 'OPEN' && (!pr.headRefName || (typeof pr.body !== 'string' && !matchesIssuePattern(pr.headRefName, issueNumber)));
  };
  if (!Array.isArray(rows) || rows.length >= 1000000 || rows.some(incomplete)) throw new Error(`Incomplete PR lookup for ${owner}/${repo}#${issueNumber}. Refusing to create a duplicate.`);
  const linked = rows.filter(pr => pr.state.toUpperCase() === 'OPEN' && (matchesIssuePattern(pr.headRefName, issueNumber) || pullRequestClosesIssue(pr, issueNumber, owner, repo)));
  return [...new Map(linked.map(pr => [pr.number, pr])).values()].sort((a, b) => a.number - b.number);
}

// Re-check after slow clone/setup and before publishing to catch a concurrent run.
export async function guardIssueCreation(options) {
  const open = await openPullsForIssue(options);
  if (open.length) throw new Error(`Issue #${options.issueNumber} already has open PRs: ${open.map(pr => '#' + pr.number).join(', ')}. Continue PR #${open[0].number} instead.`);
}
