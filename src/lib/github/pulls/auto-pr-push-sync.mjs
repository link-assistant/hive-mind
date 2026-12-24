import { currentHost } from '../../git-hosting/context.mjs';
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { comparisonSource } from '../repositories/repository-names.mjs';
import { commandOutput } from '../../runtime/errors/transient-errors.mjs';
/**
 * Post-push GitHub synchronization for auto-PR creation.
 *
 * Extracted from src/lib/github/pulls/auto-pr.mjs (issue #2175) so that file stays
 * under the 1350-line early-warning threshold that protects concurrent merges
 * (#1593). Behaviour is unchanged; the collaborators that were closure bindings
 * are now parameters.
 *
 * A push is accepted by git receive long before GitHub's compare/PR API can see
 * the new commits, so `gh pr create` run immediately after a push fails with
 * "No commits between branches". Both helpers here close that gap: the first
 * polls the compare API until it reports commits ahead, the second confirms the
 * branch itself is visible and re-pushes it (never forced) when it is not.
 */

/**
 * Poll GitHub's compare API until it reports commits ahead of the base branch.
 *
 * @param {object} deps
 * @returns {Promise<{compareReady: boolean, targetBranchForCompare: string}>}
 */
export async function waitForCompareApiReady({ argv, defaultBranch, branchName, forkedRepo, owner, repo, issueNumber, log, formatAligned, $, isTransientCompareApiError, handleCompareApiNotReady }) {
  // CRITICAL: Wait for GitHub to process the push before creating PR
  // This prevents "No commits between branches" error
  await log(`   Waiting for ${currentHost().displayName} to sync...`);

  // Use exponential backoff to wait for GitHub's compare API to see the commits
  // This is essential because GitHub has multiple backend systems:
  // - Git receive: Accepts push immediately
  // - Branch API: Returns quickly from cache
  // - Compare/PR API: May take longer to index commits
  let compareReady = false;
  let compareAttempts = 0;
  const maxCompareAttempts = 5;
  const targetBranchForCompare = argv.baseBranch || defaultBranch;
  let compareResult; // Declare outside loop so it's accessible for error checking

  while (!compareReady && compareAttempts < maxCompareAttempts) {
    compareAttempts++;
    const waitTime = Math.min(2000 * compareAttempts, 10000); // 2s, 4s, 6s, 8s, 10s

    if (compareAttempts > 1) {
      await log(`   Retry ${compareAttempts}/${maxCompareAttempts}: Waiting ${waitTime}ms for ${currentHost().displayName} to index commits...`);
    }

    await interruptibleDelay(waitTime);

    // Check if GitHub's compare API can see commits between base and head
    // This is the SAME API that gh pr create uses internally, so if this works,
    // PR creation should work too
    // For fork mode, we need to use forkUser:branchName format for the head
    let headRef;
    if (argv.fork && forkedRepo) {
      const forkUser = comparisonSource(forkedRepo);
      headRef = `${forkUser}:${branchName}`;
    } else {
      headRef = branchName;
    }
    compareResult = await $({
      mirror: false,
    })`gh api repos/${owner}/${repo}/compare/${targetBranchForCompare}...${headRef} --paginate --jq '.ahead_by' 2>&1`;

    if (compareResult.code === 0) {
      const aheadBy = parseInt(compareResult.stdout.toString().trim(), 10);
      if (argv.verbose) {
        await log(`   Compare API check: ${aheadBy} commit(s) ahead of ${targetBranchForCompare}`);
      }

      if (aheadBy > 0) {
        compareReady = true;
        await log(`   ${currentHost().displayName} compare API ready: ${aheadBy} commit(s) found`);
      } else {
        await log(`   ⚠️ ${currentHost().displayName} compare API shows 0 commits ahead (attempt ${compareAttempts}/${maxCompareAttempts})`, { level: 'warning' });
      }
    } else {
      // Issue #1829: surface compare-API failures in normal output (not
      // only verbose) so the degraded-mode decision below is explainable
      // from the logs. Build the text as a STRING — the command-stream
      // result exposes stdout/stderr as Buffers, and the transient
      // detectors call String.prototype.toLowerCase().
      const errorText = `${compareResult.stdout?.toString?.() ?? ''}${compareResult.stderr?.toString?.() ?? ''}`.trim();
      const firstLine =
        errorText
          .split('\n')
          .map(s => s.trim())
          .filter(Boolean)[0] || 'unknown';
      const transientNote = isTransientCompareApiError(errorText) ? ' (transient server error)' : '';
      await log(`   ⚠️ ${currentHost().displayName} compare API error${transientNote} (attempt ${compareAttempts}/${maxCompareAttempts}): ${firstLine}`, { level: 'warning' });
      if (argv.verbose && errorText) {
        await log(`   Compare API full output: ${errorText}`, { verbose: true });
      }
    }
  }

  if (!compareReady) {
    compareReady = await handleCompareApiNotReady({
      argv,
      forkedRepo,
      owner,
      repo,
      issueNumber,
      branchName,
      targetBranchForCompare,
      maxCompareAttempts,
      compareResult,
      log,
      formatAligned,
      $,
    });
  }

  return { compareReady, targetBranchForCompare };
}

/**
 * Confirm the pushed branch is visible on GitHub, re-pushing it (never forced)
 * when it is not.
 *
 * @param {object} deps
 * @returns {Promise<void>}
 */
export async function verifyBranchOnGitHub({ argv, tempDir, branchName, forkedRepo, owner, repo, log, $ }) {
  // Verify the push actually worked by checking GitHub API
  // When using fork mode, check the fork repository; otherwise check the original repository
  const repoToCheck = argv.fork && forkedRepo ? forkedRepo : `${owner}/${repo}`;
  const branchCheckResult = await $({
    mirror: false,
  })`gh api repos/${repoToCheck}/branches/${branchName} --jq .name 2>&1`;
  if (branchCheckResult.code === 0 && branchCheckResult.stdout.toString().trim() === branchName) {
    await log(`   Branch verified on ${currentHost().displayName}: ${branchName}`);

    // Get the commit SHA from GitHub
    const shaCheckResult = await $({
      mirror: false,
    })`gh api repos/${repoToCheck}/branches/${branchName} --jq .commit.sha 2>&1`;
    if (shaCheckResult.code === 0) {
      const remoteSha = shaCheckResult.stdout.toString().trim();
      await log(`   Remote commit SHA: ${remoteSha.substring(0, 7)}...`);
    }
  } else {
    await log(`   Warning: Branch not found on ${currentHost().displayName}!`);
    await log('   This will cause PR creation to fail.');

    if (argv.verbose) {
      await log(`   Branch check result: ${commandOutput(branchCheckResult) || 'empty'}`);

      // Show all branches on GitHub
      const allBranchesResult = await $({
        mirror: false,
      })`gh api repos/${repoToCheck}/branches --paginate --jq '.[].name' 2>&1`;
      if (allBranchesResult.code === 0) {
        await log(`   All ${currentHost().displayName} branches: ${allBranchesResult.stdout.toString().split('\n').slice(0, 5).join(', ')}...`);
      }
    }

    // Try one more push with explicit ref (without force)
    await log('   Attempting explicit push...');
    const explicitPushCmd = `git push origin HEAD:refs/heads/${branchName}`;
    if (argv.verbose) {
      await log(`   Command: ${explicitPushCmd}`);
    }
    const explicitPushResult = await $`cd ${tempDir} && ${explicitPushCmd} 2>&1`;
    if (explicitPushResult.code === 0) {
      await log('   Explicit push completed');
      if (argv.verbose && explicitPushResult.stdout?.toString()) {
        await log(`   Output: ${explicitPushResult.stdout.toString().trim()}`);
      }
      // Wait a bit more for GitHub to process
      await interruptibleDelay(3000);
    } else {
      await log(`   ERROR: Cannot push to ${currentHost().displayName}!`);
      await log(`   Error: ${commandOutput(explicitPushResult) || 'Unknown'}`);
      await log('   Force push is not allowed to preserve history');
    }
  }
}
