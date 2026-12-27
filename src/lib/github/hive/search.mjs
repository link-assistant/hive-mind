import { quietProbe } from '../../runtime/quiet-probe.mjs';

export const lookupOwnerType = ($, owner) => quietProbe($)`gh api users/${owner} --jq .type`;

export function openIssuesCommand(scope, owner, repo, label) {
  if (scope === 'repository') {
    const filter = label === undefined ? '' : ` --label "${label}"`;
    return `gh issue list --repo ${owner}/${repo} --state open${filter} --json url,title,number,createdAt`;
  }
  const qualifier = scope === 'organization' ? 'org' : 'user';
  return issueSearchCommand(`${qualifier}:${owner} is:open`);
}

const issueSearchCommand = query => `gh search issues ${query} --json url,title,number,createdAt,repository`;

export function labeledIssuesSearch(scope, owner, label) {
  const qualifier = scope === 'organization' ? 'org' : 'user';
  const filter = label.includes(' ') ? `"${label}"` : label;
  const searchQuery = `${qualifier}:${owner} is:issue is:open label:${filter}`;
  return { searchQuery, searchCmd: issueSearchCommand(`'${searchQuery}'`) };
}
