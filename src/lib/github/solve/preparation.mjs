import { confirmedCommand } from '../../runtime/exec-receipt.mjs';
import { currentHost, repositoryUrl as hostingRepositoryUrl } from '../../git-hosting/context.mjs';
/**
 * Pre-execution preparation functionality for solve.mjs
 * Handles timestamp collection, feedback detection, and pre-execution checks
 */

import { wrapDollarWithGhRetry as _wrapDollarWithGhRetry } from '../rate-limit.mjs'; // rate-limit marker (#1726): gh API calls flow through $ wrapped by caller
import { quietProbe, QUIET_PROBE } from '../../runtime/quiet-probe.mjs';
// Import feedback detection functionality
const feedback = await import('./feedback.mjs');
const { detectAndCountFeedback } = feedback;

export async function prepareFeedbackAndTimestamps({ tempDir = null, prNumber, branchName: _branchName, owner, repo, issueNumber, isContinueMode: _isContinueMode, mergeStateStatus: _mergeStateStatus, prState: _prState, argv: _argv, log, formatAligned, cleanErrorMessage: _cleanErrorMessage, $ }) {
  // Count new comments and detect feedback
  let { feedbackLines } = await detectAndCountFeedback({
    prNumber,
    branchName: _branchName,
    owner,
    repo,
    issueNumber,
    isContinueMode: _isContinueMode,
    argv: _argv,
    mergeStateStatus: _mergeStateStatus,
    prState: _prState,
    workStartTime: null, // Will be set by session management
    log,
    formatAligned,
    cleanErrorMessage: _cleanErrorMessage,
    $,
    repositoryPath: tempDir,
  });

  // Get timestamps from GitHub servers before executing the command
  await log(`${formatAligned('📅', 'Getting timestamps:', 'From GitHub servers...')}`);

  let referenceTime;
  try {
    // Get the issue's last update time
    const issueResult = await quietProbe($)`gh api repos/${owner}/${repo}/issues/${issueNumber} --jq .updated_at`;

    if (!confirmedCommand(issueResult)) {
      throw new Error(`Failed to get issue details: ${issueResult.stderr?.toString() ? issueResult.stderr.toString() : 'Unknown error'}`);
    }

    const issueUpdatedAt = new Date(issueResult.stdout.toString().trim());
    await log(formatAligned('📝', 'Issue updated:', issueUpdatedAt.toISOString(), 2));

    // Get the last comment's timestamp (if any)
    // Use --paginate to get all comments - GitHub API returns max 30 per page by default
    // Issue #2135: `mirror: false`. Only the last comment's timestamp is read
    // from this answer, but the answer itself is every comment body on the
    // issue - tens of kilobytes echoed into the log on every run.
    const commentsResult = await quietProbe($)`gh api repos/${owner}/${repo}/issues/${issueNumber}/comments --paginate --slurp`;

    if (!confirmedCommand(commentsResult)) throw new Error('Could not read comment timestamps');
    const commentsPages = JSON.parse(commentsResult.stdout.toString());
    if (!Array.isArray(commentsPages) || !commentsPages.length || !commentsPages.every(Array.isArray)) throw new Error('Incomplete timestamp response');
    const comments = commentsPages.flat();
    if (comments.some(row => !Number.isFinite(Date.parse(row?.created_at)))) throw new Error('Invalid timestamp');
    const lastCommentTime = comments.length > 0 ? new Date(comments[comments.length - 1].created_at) : null;
    if (lastCommentTime) {
      await log(formatAligned('💬', 'Last comment:', lastCommentTime.toISOString(), 2));
    } else {
      await log(formatAligned('💬', 'Comments:', 'None found', 2));
    }

    // Get the most recent pull request's timestamp
    const prsResult = await quietProbe($)`gh pr list --repo ${owner}/${repo} --limit 1 --json createdAt`;

    if (!confirmedCommand(prsResult)) throw new Error('Could not read PR timestamps');
    const prsPages = JSON.parse(prsResult.stdout.toString());
    if (!Array.isArray(prsPages)) throw new Error('Incomplete timestamp response');
    const prs = prsPages;
    if (prs.some(row => !Number.isFinite(Date.parse(row?.createdAt)))) throw new Error('Invalid timestamp');
    const lastPrTime = prs.length > 0 ? new Date(prs[0].createdAt) : null;
    if (lastPrTime) {
      await log(formatAligned('🔀', 'Recent PR:', lastPrTime.toISOString(), 2));
    } else {
      await log(formatAligned('🔀', 'Pull requests:', 'None found', 2));
    }

    // Use the most recent timestamp as reference
    referenceTime = issueUpdatedAt;
    if (lastCommentTime && lastCommentTime > referenceTime) {
      referenceTime = lastCommentTime;
    }
    if (lastPrTime && lastPrTime > referenceTime) {
      referenceTime = lastPrTime;
    }

    await log(`\n${formatAligned('✅', 'Reference time:', referenceTime.toISOString())}`);
  } catch (timestampError) {
    const sentryLib = await import('../../telemetry/sentry.mjs');
    const { reportError } = sentryLib;
    reportError(timestampError, {
      context: 'get_reference_timestamp',
      prNumber,
      issueNumber,
      operation: 'fetch_github_timestamps',
    });
    await log('Warning: Could not get GitHub timestamps, using current time as reference', { level: 'warning' });
    await log(`  Error: ${timestampError.message}`);
    referenceTime = new Date();
    await log(`  Fallback timestamp: ${referenceTime.toISOString()}`);
  }

  return { feedbackLines, referenceTime };
}

/**
 * @param {object} options
 * @param {string} [options.afterCloneStatus] - issue #4063: the `git status --porcelain`
 *   output that was already present right after the clone. Those changes are not
 *   left over from a previous session and are governed by
 *   --uncommitted-changes-after-clone, so the identical status is not re-reported.
 */
export async function checkUncommittedChanges({ tempDir, argv, log, $, needsClone = true, afterCloneStatus }) {
  // Check for uncommitted changes before running Claude
  // Only add to feedback if auto-commit is disabled
  if (!argv['auto-commit-uncommitted-changes']) {
    await log('\n🔍 Checking for uncommitted changes to include as feedback...');
    try {
      const gitStatusResult = await $({ cwd: tempDir })`git status --porcelain 2>&1`;
      if (!confirmedCommand(gitStatusResult)) throw new Error('Git status did not complete');
      const statusOutput = gitStatusResult.stdout.toString().trim();
      if (needsClone && statusOutput && afterCloneStatus && statusOutput === afterCloneStatus.trim()) {
        await log('ℹ️  The uncommitted changes are the ones already present right after the clone (see --uncommitted-changes-after-clone); not reported again', { verbose: true });
      } else if (statusOutput) {
        await log(needsClone ? '📝 Found uncommitted changes - adding to feedback' : '📝 Preserving pre-existing edits in the reused workspace and including them in recovery feedback.');

        // Issue #2313: the same restart feedback every other uncommitted-changes path uses.
        const { buildUncommittedChangesFeedback } = await import('../../git/uncommitted-changes-feedback.mjs');
        return buildUncommittedChangesFeedback(statusOutput.split('\n'));
      } else {
        await log('✅ No uncommitted changes found');
      }
    } catch (gitError) {
      const sentryLib = await import('../../telemetry/sentry.mjs');
      const { reportError } = sentryLib;
      reportError(gitError, {
        context: 'check_uncommitted_changes',
        tempDir,
        operation: 'git_status',
      });
      await log(`⚠️ Warning: Could not check git status: ${gitError.message}`, { level: 'warning' });
    }
  }
  return [];
}

export async function checkForkActions({ argv, forkedRepo, branchName, log, formatAligned, $ }) {
  // Check for GitHub Actions on fork repository if applicable
  let forkActionsUrl = null;
  if (argv.fork && forkedRepo) {
    try {
      if (currentHost().name !== 'github') {
        const latest = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(60_000) })`gh run list --repo ${forkedRepo} --branch ${branchName} --limit 1 --json url`;
        const url = confirmedCommand(latest) && JSON.parse(latest.stdout.toString())[0]?.url;
        if (!url || !url.startsWith(hostingRepositoryUrl(forkedRepo) + '/')) return null;
        await log(formatAligned('📦', 'Fork pipeline detected:', url));
        return url;
      }
      // Get fork owner from forkedRepo (format: owner/repo)
      const forkOwner = forkedRepo.split('/')[0];
      const forkRepo = forkedRepo.split('/')[1];

      // Check if workflows directory exists in the fork
      const workflowsResult = await quietProbe($)`gh api repos/${forkOwner}/${forkRepo}/contents/.github/workflows --paginate --jq '.[].name' 2>/dev/null`;

      if (confirmedCommand(workflowsResult)) {
        const workflows = workflowsResult.stdout.toString().trim();
        if (workflows) {
          // Workflows exist, construct the actions URL for the branch
          forkActionsUrl = `${hostingRepositoryUrl(forkOwner, forkRepo)}/actions?query=branch%3A${encodeURIComponent(branchName)}`;
          await log(`${formatAligned('📦', 'Fork workflows detected:', forkActionsUrl)}`);
        }
      }
    } catch {
      // No workflows or error checking - that's fine, forkActionsUrl stays null
      if (argv.verbose) {
        await log('No workflows or pipelines found on fork', { verbose: true });
      }
    }
  }

  return forkActionsUrl;
}
