const validIssue = (issue, number) => typeof issue?.title === 'string' && (issue.body == null || typeof issue.body === 'string') && (issue.number === undefined || issue.number === Number(number));

function completePages(pages, total) {
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) return false;
  const comments = pages.flat();
  if (total !== undefined && comments.length !== total) return false;
  const ids = new Set();
  for (const comment of comments) {
    if (typeof comment?.body !== 'string' || !Number.isSafeInteger(comment.id) || comment.id <= 0 || ids.has(comment.id)) return false;
    ids.add(comment.id);
  }
  return true;
}

export const readIssueRequirementSegments = async ({ owner, repo, issueNumber, runCommand, env, parseJsonCommand }) => {
  const issueResult = await runCommand({ command: 'gh', args: ['api', `repos/${owner}/${repo}/issues/${issueNumber}`], env });
  const issue = parseJsonCommand(issueResult, 'Codex capability issue discovery', value => validIssue(value, issueNumber));
  const commentsResult = await runCommand({ command: 'gh', args: ['api', '--paginate', `repos/${owner}/${repo}/issues/${issueNumber}/comments`, '--slurp'], env });
  const comments = parseJsonCommand(commentsResult, 'Codex capability comment discovery', pages => completePages(pages, issue.comments)).flat();
  const bodies = comments.map(comment => comment.body).filter(Boolean);
  return {
    segments: [{ source: `issue #${issueNumber}`, text: [issue?.title, issue?.body].filter(Boolean).join('\n') }, ...bodies.map((text, index) => ({ source: `comment ${index + 1}`, text }))],
    sources: [`issue #${issueNumber}`, ...(bodies.length > 0 ? [`${bodies.length} comment${bodies.length === 1 ? '' : 's'}`] : [])],
  };
};
