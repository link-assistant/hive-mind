export const readIssueRequirementSegments = async ({ owner, repo, issueNumber, runCommand, env, parseJsonCommand }) => {
  const issueResult = await runCommand({ command: 'gh', args: ['api', `repos/${owner}/${repo}/issues/${issueNumber}`], env });
  const issue = parseJsonCommand(issueResult, 'Codex capability issue discovery');
  const commentsResult = await runCommand({ command: 'gh', args: ['api', `repos/${owner}/${repo}/issues/${issueNumber}/comments`, '--paginate'], env });
  const comments = parseJsonCommand(commentsResult, 'Codex capability comment discovery');
  const bodies = (Array.isArray(comments) ? comments : []).map(comment => comment?.body).filter(Boolean);
  return {
    segments: [{ source: `issue #${issueNumber}`, text: [issue?.title, issue?.body].filter(Boolean).join('\n') }, ...bodies.map((text, index) => ({ source: `comment ${index + 1}`, text }))],
    sources: [`issue #${issueNumber}`, ...(bodies.length > 0 ? [`${bodies.length} comment${bodies.length === 1 ? '' : 's'}`] : [])],
  };
};
