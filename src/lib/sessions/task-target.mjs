import { parseUrl } from '../git-hosting/urls.mjs';

export function taskLink(value) {
  if (typeof value !== 'string') return null;
  const parsed = parseUrl(value);
  return parsed?.valid && ['repo', 'issue', 'pull'].includes(parsed.type) ? parsed : null;
}

export function taskLinks(info) {
  const links = [info.url, info.urlContext?.normalized, info.urlContext?.resolvedIssueUrl, info.fixProgress?.issueUrl, info.resolvedIssueUrl, info.resolvedPullRequestUrl, info.livePullRequest?.url, info.issueUrl, info.prUrl];
  // Legacy execution records have only the command. Do not match other URLs
  // in the prompt or options when the submitted target is already known.
  if (!links.some(Boolean)) links.push(String(info.command || '').match(/https?:\/\/[^\s'"`]+/)?.[0]);
  return links.filter(Boolean);
}

export function matchesTaskLink(target, info, { includeChildren = true } = {}) {
  const wanted = taskLink(target);
  if (!wanted) return false;
  return taskLinks(info).some(value => {
    const link = taskLink(value);
    if (!link || (wanted.provider || 'github') !== (link.provider || 'github')) return false;
    if (wanted.owner.toLowerCase() !== link.owner.toLowerCase() || wanted.repo.toLowerCase() !== link.repo.toLowerCase()) return false;
    return (wanted.type === 'repo' && includeChildren) || (wanted.type === link.type && String(wanted.number) === String(link.number));
  });
}

// A URL scraped from the body of a submitted PR is useful for navigation
// only. Accept a child target only when the coordinator created it.
export function matchesStopLink(target, info) {
  const submitted = info.url || info.urlContext?.normalized;
  if (!submitted) return matchesTaskLink(target, { command: info.command }, { includeChildren: false });
  if (matchesTaskLink(target, { url: submitted }, { includeChildren: false })) return true;
  return info.command === 'fix' && !!info.fixProgress?.issueUrl && matchesTaskLink(target, { url: info.fixProgress.issueUrl }, { includeChildren: false });
}
