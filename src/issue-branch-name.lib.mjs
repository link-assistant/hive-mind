const ISSUE_BRANCH = /^issue-([1-9]\d*)(?:-([a-f0-9]{8}|[a-f0-9]{12}))?$/;

export function issueBranchName(issueNumber) {
  return `issue-${issueNumber}`;
}

export function parseIssueBranchName(branch) {
  const match = typeof branch === 'string' && ISSUE_BRANCH.exec(branch);
  return match ? { issueNumber: match[1], randomId: match[2] ?? null } : null;
}

export function isValidIssueBranchName(branch, issueNumber = null) {
  const parsed = parseIssueBranchName(branch);
  return Boolean(parsed && (issueNumber === null || parsed.issueNumber === String(issueNumber)));
}

export function getIssueBranchPrefix(issueNumber) {
  return `${issueBranchName(issueNumber)}-`;
}

export function matchesIssuePattern(branch, issueNumber) {
  return isValidIssueBranchName(branch, issueNumber);
}

export function detectBranchFormat(branch) {
  const parsed = parseIssueBranchName(branch);
  if (!parsed) return null;
  if (parsed.randomId === null) return 'canonical';
  return parsed.randomId.length === 8 ? 'legacy' : 'new';
}

/** Recognize the issue prefix on manually named heads as well as solver branches. */
export function extractIssueBranchNumber(branch) {
  return typeof branch === 'string' ? (branch.match(/^issue-([1-9]\d*)(?:-|$)/i)?.[1] ?? null) : null;
}
