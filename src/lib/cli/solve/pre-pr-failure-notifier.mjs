import { getTrackedToolCommentIds, isFailureAlreadyReportedOnTarget, postTrackedComment, SOLUTION_DRAFT_FAILED_MARKER } from '../../github/comments/tool-comments.mjs';
import { isPrepareOnly } from '../../formal-ai/index.mjs';
import { extractForkReplacementBlockedDetails, isForkReplacementBlockedReason, GITHUB_FORK_SUPPORT_URL } from './repository-recovery-message.mjs';
import { FORK_DIVERGENCE_RESOLUTION_OPTION, buildForkDivergenceFailureActionSection, buildGitHubServerPushFailureActionSection } from '../../github/repositories/branch-divergence.mjs';
import { emptyRepositoryFailure } from '../tasks/failure-signature.mjs';

export { FORK_DIVERGENCE_RESOLUTION_OPTION };

const truncate = (value, maxLength = 2000) => {
  const text = value === null || value === undefined ? '' : String(value);
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 22)}\n... truncated ...`;
};

const fence = value => truncate(value || 'Unknown error').replaceAll('```', '` ` `');

/**
 * Issue #2141: the failure comment was the *only* record of the run — the reason
 * said "Agent reported error: [object Object]", `--attach-logs` was off, and the
 * session log was never published, so the root cause could not be recovered
 * afterwards. Say what is missing and how to make the next run diagnosable.
 */
const buildLogLine = (logAttachmentAttempted, includeRerunDiagnostics) => {
  if (logAttachmentAttempted) return 'Log attachment was attempted but failed. Check the solver terminal log for details.';
  const logStatus = 'Log attachment was disabled. Check the solver terminal log for details.';
  return includeRerunDiagnostics ? `${logStatus} If you decide to rerun, use \`--attach-logs --verbose\` to collect and attach detailed diagnostics.` : logStatus;
};

const isForkDivergenceFailure = reason => {
  const normalizedReason = String(reason || '').toLowerCase();
  return normalizedReason.includes('fork divergence') || (normalizedReason.includes('fork') && normalizedReason.includes('non-fast-forward')) || normalizedReason.includes('force-with-lease');
};

const extractUrlAfter = (reason, label) => {
  const match = String(reason || '').match(new RegExp(`${label}\\s+(https://github\\.com/[^\\s;]+)`, 'i'));
  return match ? match[1] : null;
};

const isPushRejectionFailure = reason => {
  const normalizedReason = String(reason || '').toLowerCase();
  return normalizedReason.includes('push rejected for ') || (normalizedReason.includes('failed to push') && /\bgithub\.com\b/.test(normalizedReason));
};

export function buildPrePullRequestFailureActionSection(reason = '') {
  const normalizedReason = String(reason || '').toLowerCase();
  const isForkOrRecoveryFailure = normalizedReason.includes('fork') || normalizedReason.includes('auto-recovery') || normalizedReason.includes('repository setup');

  if (normalizedReason.startsWith('repository setup failed - network error')) {
    return `### What you can do
- Check your network connection, proxy and [GitHub status](https://www.githubstatus.com/).
- Retry when connectivity returns. Use a fresh directory and inspect any partial checkout separately.`;
  }
  if (normalizedReason.startsWith('repository setup failed - clone')) {
    return `### What you can do
- Check the clone error above, repository access and available disk space. Keep any existing files safe and retry in a fresh directory.`;
  }

  if (emptyRepositoryFailure.test(normalizedReason)) {
    return `### What you can do
- Ask someone with write access to create the first commit, for example by adding a README on GitHub.
- If you have write access, run the solver with \`--auto-init-repository\` to create the first commit.
- Rerun the solver once the repository contains a commit.`;
  }

  if (isForkReplacementBlockedReason(reason)) {
    const details = extractForkReplacementBlockedDetails(reason);
    const repository = details.existingRepository || 'the existing repository';
    const upstream = details.expectedUpstream || 'the expected upstream repository';

    return `### What happened
- Hive Mind found \`${repository}\` where it needed a GitHub fork of \`${upstream}\`.
- It could not prove whether the existing repository has unique commits, so it did not delete it automatically.

### What you can do
- Recover the fork without deleting: if \`${repository}\` was a fork of \`${upstream}\` that GitHub detached (for example after a private/public visibility change), ask GitHub Support at ${GITHUB_FORK_SUPPORT_URL} ("Attach, detach or reroute forks") to re-attach it. Detachment from a visibility change is documented as permanent, so this is not guaranteed, and while detached the repository cannot open a cross-repository pull request to \`${upstream}\`.
- Repository owner path: back up any needed work, then delete, rename, archive, or repair \`${repository}\` in GitHub and rerun the solver.
- External-owner path: ask the repository owner or a Hive Mind administrator to clean it up and rerun the solver.
- Use \`--allow-force-non-fork-repository-deletion\` only after confirming that deleting \`${repository}\` is acceptable and any unique commits can be lost.`;
  }

  if (isForkDivergenceFailure(reason)) {
    return buildForkDivergenceFailureActionSection({
      snapshot: {
        fetchError: 'No fork divergence inspection data was attached to this failure reason.',
      },
    });
  }

  // Issue #3552: GitHub failed while updating the ref; waiting and rerunning
  // is the remedy, merging or force-pushing is not.
  if (normalizedReason.includes('github server error while pushing')) {
    return buildGitHubServerPushFailureActionSection({ branchUrl: extractUrlAfter(reason, 'inspect') });
  }

  if (isPushRejectionFailure(reason)) {
    const branchUrl = extractUrlAfter(reason, 'inspect');
    const compareUrl = extractUrlAfter(reason, 'compare');
    return `### What you can do
- Inspect the remote branch${branchUrl ? `: ${branchUrl}` : ' named in the failure'}.
- Compare the base and head histories${compareUrl ? `: ${compareUrl}` : ' using the compare link named in the failure'}.
- Branch owner path: merge the remote branch state or choose a new branch name, then rerun the solver.
- Manual force-push remains blocked until a human confirms that overwriting the remote branch is safe.`;
  }

  if (isForkOrRecoveryFailure) {
    return `### What you can do
- Repository owner path: remove, rename, archive, initialize, or otherwise repair the affected fork or repository in GitHub, then rerun the solver.
- External-owner path: ask a Hive Mind administrator to handle manual recreation or fix of the repository and rerun the solver.
- Repository deletion can require a separate GitHub account or token with repository deletion permission; Hive Mind does not rely on that permission by default.`;
  }

  // Issue #2492: the reason was not classified, so do not guess a cause (an
  // "Auto-restart limit reached" run was told to fix its account or permissions).
  return `### What you can do
- Check the reason above and the log before deciding whether to rerun the solver.`;
}

export function shouldNotifyIssueAboutPrePullRequestFailure({ code, globalState }) {
  if (code === 0) return false;
  if (!globalState?.issueNumber || !globalState?.owner || !globalState?.repo) return false;
  if (globalState?.createdPR?.number) return false;
  if (globalState.prePullRequestFailureNotificationPosted || globalState.prePullRequestFailureNotificationInProgress) return false;
  return getTrackedToolCommentIds().size === 0;
}

export function resolvePreExitFailureNotificationTarget({ code, globalState }) {
  if (code === 0) return null;
  if (!globalState?.owner || !globalState?.repo) return null;
  if (globalState.preExitFailureNotificationPosted || globalState.preExitFailureNotificationInProgress) return null;

  const owner = globalState.owner;
  const repo = globalState.repo;
  const issueNumber = globalState.issueNumber || null;
  const prNumber = globalState.createdPR?.number || globalState.prNumber || null;

  if (prNumber) {
    if (globalState.pullRequestFailureNotificationPosted || globalState.pullRequestFailureNotificationInProgress) return null;
    // Issue #2397: the failure path may already have posted a failure report
    // (e.g. attachLogToGitHub's "Log Upload Failed" comment, which returns
    // false and therefore never set the flags above). One report is enough.
    if (isFailureAlreadyReportedOnTarget({ owner, repo, targetNumber: prNumber })) return null;
    return {
      targetType: 'pr',
      targetNumber: prNumber,
      owner,
      repo,
      issueNumber,
      prNumber,
    };
  }

  if (!issueNumber) return null;
  if (globalState.prePullRequestFailureNotificationPosted || globalState.prePullRequestFailureNotificationInProgress) return null;
  if (getTrackedToolCommentIds().size !== 0) return null;

  return {
    targetType: 'issue',
    targetNumber: issueNumber,
    owner,
    repo,
    issueNumber,
    prNumber: null,
  };
}

export function buildPrePullRequestFailureComment({ reason, owner, repo, issueNumber, argv = {}, logAttachmentAttempted = false, failureActionSection = null }) {
  const tool = argv.tool || 'claude';
  const modelLine = argv.model ? `\n- **Requested model**: \`${argv.model}\`` : '';
  const logLine = buildLogLine(logAttachmentAttempted, !failureActionSection);
  const actionSection = failureActionSection || buildPrePullRequestFailureActionSection(reason);

  return `## 🚨 ${SOLUTION_DRAFT_FAILED_MARKER}

The automated solver stopped before creating a pull request, so no PR was opened for this issue.

### Failure
- **Repository**: \`${owner}/${repo}\`
- **Issue**: #${issueNumber}
- **Tool**: \`${tool}\`${modelLine}

**Reason**
\`\`\`text
${fence(reason)}
\`\`\`

${actionSection}

${logLine}
`;
}

export function buildExistingPullRequestFailureComment({ reason, owner, repo, prNumber, issueNumber = null, argv = {}, logAttachmentAttempted = false, failureActionSection = null }) {
  const tool = argv.tool || 'claude';
  const modelLine = argv.model ? `\n- **Requested model**: \`${argv.model}\`` : '';
  const issueLine = issueNumber ? `\n- **Linked issue**: #${issueNumber}` : '';
  const logLine = buildLogLine(logAttachmentAttempted, !failureActionSection);
  const actionSection = failureActionSection || buildPrePullRequestFailureActionSection(reason);

  return `## 🚨 ${SOLUTION_DRAFT_FAILED_MARKER}

The automated solver stopped while continuing this existing pull request, so the failure details are posted here for review.

### Failure
- **Repository**: \`${owner}/${repo}\`
- **Pull request**: #${prNumber}${issueLine}
- **Tool**: \`${tool}\`${modelLine}

**Reason**
\`\`\`text
${fence(reason)}
\`\`\`

${actionSection}

${logLine}
`;
}

const markNotificationPosted = ({ globalState, targetType }) => {
  globalState.preExitFailureNotificationPosted = true;
  if (targetType === 'pr') {
    globalState.pullRequestFailureNotificationPosted = true;
  } else {
    globalState.prePullRequestFailureNotificationPosted = true;
  }
};

export async function notifyIssueAboutPrePullRequestFailure(options) {
  const { code, reason, failureActionSection = null, argv = {}, globalState = globalThis, $, log = async () => {}, getLogFile, shouldAttachLogs = false, attachLogToGitHub, sanitizeLogContent, rawCommand = null, postComment = postTrackedComment } = options;
  if (isPrepareOnly(argv)) return { notified: false, skipped: true };

  const target = resolvePreExitFailureNotificationTarget({ code, globalState });
  if (!target) {
    const prNumber = globalState?.createdPR?.number || globalState?.prNumber || null;
    if (code !== 0 && prNumber && isFailureAlreadyReportedOnTarget({ owner: globalState.owner, repo: globalState.repo, targetNumber: prNumber })) {
      await log(`  ℹ️  Failure already reported on pull request #${prNumber} by an earlier tool comment; not posting another.`);
    }
    return { notified: false, skipped: true };
  }

  const { owner, repo, issueNumber, prNumber, targetType, targetNumber } = target;
  const targetLabel = targetType === 'pr' ? `pull request #${targetNumber}` : `issue #${targetNumber}`;
  const actionSection = failureActionSection || buildPrePullRequestFailureActionSection(reason);
  globalState.preExitFailureNotificationInProgress = true;
  if (targetType === 'pr') {
    globalState.pullRequestFailureNotificationInProgress = true;
  } else {
    globalState.prePullRequestFailureNotificationInProgress = true;
  }

  try {
    if (shouldAttachLogs && getLogFile && attachLogToGitHub && sanitizeLogContent) {
      await log(`\n📄 Notifying ${targetLabel} about solver failure with logs...`);
      const errorPrefix = targetType === 'pr' ? `The solver stopped while continuing pull request #${targetNumber}.` : 'The solver stopped before creating a pull request.';
      try {
        const uploaded = await attachLogToGitHub({
          logFile: getLogFile(),
          targetType,
          targetNumber,
          owner,
          repo,
          $,
          log,
          sanitizeLogContent,
          verbose: argv.verbose,
          errorMessage: [`${errorPrefix}\n\nReason: ${reason || 'Unknown error'}`, globalState.failurePreservationNote].filter(Boolean).join('\n\n'),
          failureActionSection: actionSection,
          argv,
          requestedModel: argv.originalModel || argv.model,
          tool: argv.tool || 'claude',
        });
        if (uploaded) {
          markNotificationPosted({ globalState, targetType });
          return { notified: true, method: 'log-upload' };
        }
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        await log(`  ⚠️  Could not upload solver failure log: ${message}`, { level: 'warning' });
      }
      // Issue #2397: a failed upload still posts a "Log Upload Failed"
      // failure report carrying the reason. Posting the fallback below on
      // top of it produced a second comment saying the same thing.
      if (isFailureAlreadyReportedOnTarget({ owner, repo, targetNumber })) {
        markNotificationPosted({ globalState, targetType });
        await log(`  ℹ️  Failure already reported on ${targetLabel} by the log upload failure comment; not posting another.`);
        return { notified: true, method: 'log-upload-failure-report' };
      }
    }

    await log(`\n💬 Notifying ${targetLabel} about solver failure...`);
    const body =
      targetType === 'pr'
        ? buildExistingPullRequestFailureComment({
            reason,
            owner,
            repo,
            prNumber,
            issueNumber,
            argv,
            rawCommand,
            logAttachmentAttempted: shouldAttachLogs,
            failureActionSection,
          })
        : buildPrePullRequestFailureComment({
            reason,
            owner,
            repo,
            issueNumber,
            argv,
            rawCommand,
            logAttachmentAttempted: shouldAttachLogs,
            failureActionSection,
          });
    const posted = await postComment({ $, owner, repo, targetNumber, body: [body, globalState.failurePreservationNote].filter(Boolean).join('\n\n') });
    if (posted.ok) {
      markNotificationPosted({ globalState, targetType });
      await log(`  ✅ Solver failure comment posted to ${targetLabel}${posted.commentId ? ` (id=${posted.commentId})` : ''}`);
      return { notified: true, method: 'comment', commentId: posted.commentId || null };
    }
    await log(`  ⚠️  Could not post solver failure comment: ${posted.stderr?.toString() || 'unknown error'}`, { level: 'warning' });
    return { notified: false, error: posted.stderr?.toString() || 'unknown error' };
  } finally {
    globalState.preExitFailureNotificationInProgress = false;
    if (targetType === 'pr') {
      globalState.pullRequestFailureNotificationInProgress = false;
    }
    globalState.prePullRequestFailureNotificationInProgress = false;
  }
}
