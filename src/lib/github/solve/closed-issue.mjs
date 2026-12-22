export const CLOSED_ISSUE_MERGE_OPTIONS = {
  'auto-merge-completed-issues': {
    type: 'boolean',
    description: 'Allow --auto-merge when the linked issue was closed as completed.',
    default: true,
  },
  'auto-merge-duplicate-issues': {
    type: 'boolean',
    description: 'Allow --auto-merge when the linked issue was closed as a duplicate.',
    default: true,
  },
  'auto-merge-not-planned-issues': {
    type: 'boolean',
    description: 'Allow --auto-merge when the linked issue was closed as not planned.',
    default: false,
  },
};

/** The policy only gates an already requested automatic merge. */
export const closedIssueMergePolicy = (argv = {}) => ({
  completed: argv.autoMergeCompletedIssues ?? argv['auto-merge-completed-issues'] ?? CLOSED_ISSUE_MERGE_OPTIONS['auto-merge-completed-issues'].default,
  duplicate: argv.autoMergeDuplicateIssues ?? argv['auto-merge-duplicate-issues'] ?? CLOSED_ISSUE_MERGE_OPTIONS['auto-merge-duplicate-issues'].default,
  not_planned: argv.autoMergeNotPlannedIssues ?? argv['auto-merge-not-planned-issues'] ?? CLOSED_ISSUE_MERGE_OPTIONS['auto-merge-not-planned-issues'].default,
});

/** GitHub REST uses state_reason, GraphQL and gh issue view use stateReason. */
export function closedIssueBlocker(issue, policy, issueNumber = issue?.number) {
  if (String(issue?.state).toLowerCase() !== 'closed') return null;
  const reason = String(issue.state_reason ?? issue.stateReason ?? '').toLowerCase();
  const recognized = Object.hasOwn(policy, reason);
  if (recognized && policy[reason] === true) return null;
  const description = { completed: 'as completed', duplicate: 'as a duplicate', not_planned: 'as not planned' }[reason];
  return {
    reason: 'issue_closed',
    message: `Issue #${issueNumber} was closed ${recognized ? description : 'without a recognized reason'}.`,
    details: [],
    resolution: `If the work should proceed, reopen issue #${issueNumber} and rerun solve, or merge this pull request manually.`,
  };
}

// A ready, unmerged PR keeps success=false for merge callers and log attachment.
// A top-level reason alone cannot rule out a simultaneous review or link blocker.
export const isClosedIssueHold = result => result?.success === false && result.reason === 'issue_closed' && result.mergeBlockers?.length === 1 && result.mergeBlockers[0]?.reason === 'issue_closed';

export const CLOSED_ISSUE_HOLD_STATUS = 'Pull request ready. Auto-merge held because the linked issue is closed. The pull request and branch remain available for review.';
