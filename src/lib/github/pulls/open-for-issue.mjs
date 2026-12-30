import { matchesIssuePattern } from '../issue-branch.mjs';
import { pullRequestClosesIssue } from '../linking.mjs';
import { QUIET_PROBE } from '../../runtime/quiet-probe.mjs';

// Without --search, gh paginates the repository connection, bypassing the
// search index delay, 1000-result cap and default-base linking restriction.
export async function openPullsForIssue({ $, owner, repo, issueNumber }) {
  const result = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(30000) })`gh pr list --repo ${owner}/${repo} --state open --json number,headRefName,state,body,url --limit 1000000`;
  const rows = result?.code === 0 && JSON.parse(result.stdout.toString());
  const seen = new Map();
  const incomplete = pr => {
    const state = typeof pr?.state === 'string' && pr.state.toUpperCase();
    if (!Number.isSafeInteger(pr?.number) || pr.number <= 0 || !['OPEN', 'MERGED', 'CLOSED'].includes(state)) return true;
    const previous = seen.get(pr.number);
    if (previous) {
      const wasOpen = previous.state.toUpperCase() === 'OPEN';
      if (state !== 'OPEN') return wasOpen;
      if (!wasOpen || ['body', 'headRefName', 'url'].some(key => previous[key] !== pr[key])) return true;
    }
    seen.set(pr.number, pr);
    return state === 'OPEN' && (typeof pr.headRefName !== 'string' || !pr.headRefName.trim() || (typeof pr.body !== 'string' && !matchesIssuePattern(pr.headRefName, issueNumber)));
  };
  if (!Array.isArray(rows) || rows.length >= 1000000 || rows.some(incomplete)) throw new Error(`Incomplete PR lookup for ${owner}/${repo}#${issueNumber}. Refusing to create a duplicate.`);
  const linked = [...seen.values()].filter(pr => pr.state.toUpperCase() === 'OPEN' && (matchesIssuePattern(pr.headRefName, issueNumber) || pullRequestClosesIssue(pr, issueNumber, owner, repo)));
  return linked.sort((a, b) => a.number - b.number);
}

// Re-check after slow clone/setup and before publishing to catch a concurrent run.
export async function guardIssueCreation(options) {
  const open = await openPullsForIssue(options);
  if (open.length) throw new Error(`Issue #${options.issueNumber} already has open PRs: ${open.map(pr => '#' + pr.number).join(', ')}. Continue PR #${open[0].number} instead.`);
}
