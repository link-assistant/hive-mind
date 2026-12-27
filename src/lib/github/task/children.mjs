import { currentHost } from '../../git-hosting/context.mjs';
import { commandOutput, runCommand } from '../fix/github.mjs';
import { createTaskIssue } from './issue-creation.mjs';
import { appendOrReplaceParentSplitSection, buildAddSubIssueApiArgs, buildIssueRestIdApiArgs, formatChildIssueBody } from './split.mjs';
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';

export async function fetchIssue(issue) {
  const issueJson = await commandOutput(runCommand, 'gh', ['issue', 'view', String(issue.number), '--repo', `${issue.owner}/${issue.repo}`, '--json', 'title,body,number,url,labels']);
  const data = JSON.parse(issueJson);
  return {
    owner: issue.owner,
    repo: issue.repo,
    number: data.number,
    url: data.url,
    title: data.title,
    body: data.body || '',
    labels: Array.isArray(data.labels) ? data.labels.map(label => label.name).filter(Boolean) : [],
  };
}

async function fetchIssueRestId(issue) {
  const id = Number(await commandOutput(runCommand, 'gh', buildIssueRestIdApiArgs(issue)));
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`Could not resolve REST id for issue #${issue.number}`);
  }
  return id;
}

export async function createChildIssue(parentIssue, task, index, splitCount) {
  // createTaskIssue sanitizes title and body, retries transient failures and
  // never retries into a duplicate (issues #3326, #3552).
  const created = await createTaskIssue({
    repository: { url: parentIssue.url, owner: parentIssue.owner, repo: parentIssue.repo, fullName: `${parentIssue.owner}/${parentIssue.repo}` },
    title: task.title,
    body: formatChildIssueBody({ parentIssue, task, index, splitCount }),
    labels: parentIssue.labels,
  });
  const restId = await fetchIssueRestId(created);
  return {
    owner: created.owner,
    repo: created.repo,
    number: created.number,
    restId,
    url: created.url,
    title: task.title,
  };
}

export async function linkChildIssue(parentIssue, childIssue) {
  // Split Tasks is the persistent, bidirectional link for Bitbucket.
  if (currentHost().name === 'bitbucket') return;
  await commandOutput(runCommand, 'gh', buildAddSubIssueApiArgs({ parentIssue, subIssueId: childIssue.restId }));
}

export async function updateParentIssue(parentIssue, childIssues) {
  const body = appendOrReplaceParentSplitSection(parentIssue.body, childIssues);
  const safeBody = await sanitizeForPublication(body);
  await commandOutput(runCommand, 'gh', ['issue', 'edit', String(parentIssue.number), '--repo', `${parentIssue.owner}/${parentIssue.repo}`, '--body', safeBody]);
  const childList = childIssues.map(issue => `- #${issue.number} ${issue.title}`).join('\n');
  const safeComment = await sanitizeForPublication(`Split into ${childIssues.length} tasks:\n\n${childList}`);
  await commandOutput(runCommand, 'gh', ['issue', 'comment', String(parentIssue.number), '--repo', `${parentIssue.owner}/${parentIssue.repo}`, '--body', safeComment]);
}
