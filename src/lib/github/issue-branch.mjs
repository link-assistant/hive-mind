// The branch is a discovery hint. Do not restrict it to hashes emitted by solve.
export function parseIssueBranchName(branch) {
  const match = typeof branch === 'string' && /^issue-([1-9]\d*)(?:-([^\s]+))?$/i.exec(branch);
  return match && Number.isSafeInteger(Number(match[1])) && !/\p{Cc}/u.test(branch) ? { issueNumber: match[1], randomId: match[2] ?? null } : null;
}

export function matchesIssuePattern(branch, issueNumber) {
  return parseIssueBranchName(branch)?.issueNumber === String(issueNumber);
}
