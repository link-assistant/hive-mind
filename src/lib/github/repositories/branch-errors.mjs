#!/usr/bin/env node
import { forkDestination, forkRepositoryName, sameRepositoryPath } from './repository-names.mjs';
import { repositoryUrl as hostingRepositoryUrl, pullUrlFor as hostingPullUrl } from '../../git-hosting/context.mjs';
('use strict');

/**
 * Branch error handling module for solve.mjs
 * Provides improved error messages for branch checkout/creation failures
 */

// Import Sentry integration
import { reportError } from '../../telemetry/sentry.mjs';

import { wrapDollarWithGhRetry as _wrapDollarWithGhRetry } from '../rate-limit.mjs'; // rate-limit marker (#1726): gh API calls flow through $ wrapped by caller
import { validPath } from '../../git-hosting/hosts.mjs';
import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { setupDiagnostic } from '../../runtime/errors/repository-setup-failure.mjs';
import { completeGitOutput } from '../../git/verified-output.mjs';
import { shellQuote } from '../../runtime/shell-command.mjs';
import { QUIET_PROBE, quietProbe } from '../../runtime/quiet-probe.mjs'; // issue #2130: keep read-only probe payloads out of the attached log
const safeLogger =
  write =>
  (text, ...rest) =>
    write(sanitizeCredentialText(text), ...rest);

function verifiedRef(result, branch) {
  if (!completeGitOutput(result)) return false;
  const data = JSON.parse(result.stdout.toString());
  return data?.ref === 'refs/heads/' + branch && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.object?.sha);
}

export async function handleBranchCheckoutError({ branchName, prNumber, errorOutput, issueUrl, owner, repo, tempDir, argv, formatAligned, log: write, $ }) {
  const log = safeLogger(write);
  // Check if this is a PR from a fork
  let isForkPR = false;
  let forkOwner = null;
  let forkRepoName = null; // Track the actual fork repo name (may be prefixed)
  let suggestForkOption = false;
  let branchExistsInFork = false;

  if (prNumber) {
    const signal = AbortSignal.timeout(15000);
    try {
      const prCheckResult = await quietProbe($, { signal })`gh pr view ${prNumber} --repo ${owner}/${repo} --json headRepositoryOwner,headRefName,headRepository 2>/dev/null`;
      if (completeGitOutput(prCheckResult)) {
        const prData = JSON.parse(prCheckResult.stdout.toString());
        if (prData.headRefName === branchName && validPath(prData.headRepositoryOwner?.login) && validPath(prData.headRepository?.name) && !sameRepositoryPath(`${prData.headRepositoryOwner.login}/${prData.headRepository.name}`, `${owner}/${repo}`)) {
          isForkPR = true;
          forkOwner = prData.headRepositoryOwner.login;
          forkRepoName = prData.headRepository.name;
          const forkRepoFullName = `${forkOwner}/${forkRepoName}`;

          // Check if the branch exists in the fork
          try {
            const branchCheckResult = await quietProbe($, { signal })`gh api repos/${forkRepoFullName}/git/ref/heads/${branchName} 2>/dev/null`;
            if (verifiedRef(branchCheckResult, branchName)) {
              branchExistsInFork = true;
            }
          } catch (e) {
            reportError(e, {
              context: 'check_fork_for_branch',
              prNumber,
              forkOwner,
              forkRepoFullName,
              branchName,
              operation: 'verify_fork_branch',
            });
            // Branch doesn't exist in fork or can't access it
          }
        }
      }
    } catch (e) {
      reportError(e, {
        context: 'handle_branch_checkout_error',
        prNumber,
        branchName,
        operation: 'analyze_branch_error',
      });
      // Ignore error, proceed with default message
    }

    // A different user's fork cannot establish where the PR branch lives.
    if (!isForkPR) {
      try {
        const userResult = await quietProbe($, { signal })`gh api user --jq .login`;
        if (completeGitOutput(userResult)) {
          const currentUser = forkDestination(userResult.stdout.toString().trim());
          if (!validPath(currentUser)) throw new Error('Unverified fork owner');
          // Determine fork name based on --prefix-fork-name-with-owner-name option
          const userForkRepoName = forkRepositoryName(owner, repo, argv?.prefixForkNameWithOwnerName);
          const userForkRepo = `${currentUser}/${userForkRepoName}`;
          const forkCheckResult = await quietProbe($, { signal })`gh repo view ${userForkRepo} --json parent 2>/dev/null`;
          if (completeGitOutput(forkCheckResult)) {
            const forkData = JSON.parse(forkCheckResult.stdout.toString());
            if (forkData.parent?.owner && sameRepositoryPath(`${forkData.parent.owner.login}/${forkData.parent.name}`, `${owner}/${repo}`)) {
              forkOwner = currentUser;
              forkRepoName = userForkRepoName;
              suggestForkOption = true;

              // Check if the branch exists in user's fork

              try {
                const branchCheckResult = await quietProbe($, { signal })`gh api repos/${userForkRepo}/git/ref/heads/${branchName} 2>/dev/null`;
                if (verifiedRef(branchCheckResult, branchName)) {
                  branchExistsInFork = true;
                }
              } catch (e) {
                reportError(e, {
                  context: 'check_user_fork_branch',
                  userForkOwner: currentUser,
                  userForkRepoName,
                  branchName,
                  operation: 'check_branch_in_user_fork',
                });
              }
            }
          }
        }
      } catch (e) {
        reportError(e, {
          context: 'handle_branch_checkout_error',
          prNumber,
          branchName,
          operation: 'analyze_branch_error',
        });
        // Ignore error, proceed with default message
      }
    }
  }

  await log(`${formatAligned('❌', 'BRANCH CHECKOUT FAILED', '')}`, { level: 'error' });
  await log('');

  // Provide a clearer explanation of what happened
  await log('  🔍 What happened:');
  await log(`     Failed to checkout the branch '${branchName}' for PR #${prNumber}.`);
  await log(`     Repository: ${hostingRepositoryUrl(owner, repo)}`);
  await log(`     Pull Request: ${hostingPullUrl(owner, repo, prNumber)}`);
  if (errorOutput.includes('is not a commit')) {
    await log(`     Git could not resolve the local checkout reference. Verify the fetch and remote permissions.`);
  } else {
    await log('     Git was unable to find or access the branch.');
  }
  await log('');

  // Only show git output if it's not the typical "not a commit" error
  if (!errorOutput.includes('is not a commit') || argv?.verbose) {
    await log('  📦 Git error details:');
    for (const line of setupDiagnostic(errorOutput).split('\n')) {
      await log(`     ${line}`);
    }
    await log('');
  }

  const fork = forkOwner && forkRepoName ? hostingRepositoryUrl(forkOwner, forkRepoName) : null;
  if (fork && branchExistsInFork) {
    await log(`     The branch '${branchName}' exists in the fork ${fork}.`);
  } else {
    await log(`     Could not verify branch '${branchName}'${fork ? ' in ' + fork : ''}. Check repository access and the branch name.`);
  }
  await log('');

  // Provide clear solutions
  await log('  🔧 How to fix this:');

  if (isForkPR || suggestForkOption) {
    await log('');
    await log('  ┌──────────────────────────────────────────────────────────┐');
    await log('  │  RECOMMENDED: Use the --fork option                     │');
    await log('  └──────────────────────────────────────────────────────────┘');
    await log('');
    await log('  Run this command:');
    const fullUrl = prNumber ? hostingPullUrl(owner, repo, prNumber) : issueUrl;
    await log(`    solve ${shellQuote(fullUrl)} --fork`);
    await log('');
    await log('  Verify the fork remote and your write access before pushing.');
    await log('');
    await log('  Alternative options:');
    await log(`    • Verify PR details: gh pr view ${prNumber} --repo ${owner}/${repo}`);
    await log(`    • Check your local setup: cd ${shellQuote(tempDir)} && git remote`);
  } else {
    await log(`     1. Verify PR branch exists: gh pr view ${prNumber} --repo ${owner}/${repo}`);
    await log(`     2. Check remote branches: cd ${shellQuote(tempDir)} && git branch -r`);
    await log(`     3. Try fetching manually: cd ${shellQuote(tempDir)} && git fetch origin`);
    await log('');
    await log("     If you don't have write access to this repository,");
    await log('     consider using the --fork option:');
    const altFullUrl = prNumber ? hostingPullUrl(owner, repo, prNumber) : issueUrl;
    await log(`       solve ${shellQuote(altFullUrl)} --fork`);
  }
}

export async function handleBranchCreationError({ branchName, errorOutput, tempDir, owner, repo, baseBranch, branchSource, formatAligned, log: write }) {
  const log = safeLogger(write);
  await log(`${formatAligned('❌', 'BRANCH CREATION FAILED', '')}`, { level: 'error' });
  await log('');
  await log('  🔍 What happened:');
  await log(`     Unable to create branch '${branchName}'.`);
  if (owner && repo) {
    await log(`     Repository: ${hostingRepositoryUrl(owner, repo)}`);
  }
  await log('');
  await log('  📦 Git output:');
  for (const line of setupDiagnostic(errorOutput).split('\n')) {
    await log(`     ${line}`);
  }
  await log('');

  // Issue #1959: A failure to create the branch from origin/<baseBranch> looks
  // identical at the git level to an empty repository ("is not a commit"). Only
  // treat it as "empty repo" when the failing ref is NOT a custom base branch.
  // When a custom base branch is involved and the error references it, report the
  // real root cause: the requested base branch does not exist in the local checkout. Verify the remote and fetch permissions.
  const errorMentionsBaseRef = baseBranch && (errorOutput.includes(`origin/${baseBranch}`) || errorOutput.includes(`'${baseBranch}'`));
  const looksLikeMissingRef = errorOutput.includes('is not a commit') || errorOutput.includes('not a valid object name') || errorOutput.includes('unknown revision') || errorOutput.includes('did not match any');
  const isMissingBaseBranchError = branchSource === 'custom' && errorMentionsBaseRef && looksLikeMissingRef;

  if (isMissingBaseBranchError) {
    await log('  💡 Root cause:');
    await log(`     The requested base branch '${baseBranch}' does not exist in the local checkout. Verify the remote and fetch permissions.`);
    await log('     A branch cannot be created from a base branch that is not there.');
    await log('');
    await log('  🔧 How to fix:');
    await log('     • Check the branch name for typos (a single extra/missing character is enough)');
    await log('     • Omit --base-branch to use the repository default branch');
    if (owner && repo) {
      await log(`     • List existing branches: gh api repos/${owner}/${repo}/branches --paginate --jq .[].name`);
    } else {
      await log('     • List existing branches: git branch -r');
    }
    return;
  }

  // Check if this is an empty repository error (no commits to branch from)
  const isEmptyRepoError = errorOutput.includes('is not a commit') || errorOutput.includes('not a valid object name') || errorOutput.includes('unknown revision');
  if (isEmptyRepoError) {
    await log('  💡 Root cause:');
    await log('     If the repository appears to be empty, confirm that it has no commits and that the fetch succeeded.');
    await log('     Cannot create a branch from a non-existent commit.');
    await log('');
    await log('  🔧 How to fix:');
    await log('     Only use --auto-init-repository for a confirmed empty repository.');
    if (owner && repo) {
      await log(`       solve ${hostingRepositoryUrl(owner, repo)}/issues/<number> --auto-init-repository`);
    } else {
      await log('       solve <issue-url> --auto-init-repository');
    }
    await log('');
    await log('     This will create a simple README.md file to make the repository non-empty,');
    await log('     allowing branch creation and pull request workflows to proceed.');
  } else {
    await log('  💡 Possible causes:');
    await log('     • Branch name already exists');
    await log('     • Uncommitted changes in repository');
    await log('     • Git configuration issues');
    await log('');
    await log('  🔧 How to fix:');
    await log('     1. Try running the command again (uses random names)');
    await log(`     2. Check git status: cd ${shellQuote(tempDir)} && git status`);
    await log(`     3. View existing branches: cd ${shellQuote(tempDir)} && git branch -a`);
  }
}

export async function handleBranchVerificationError({ isContinueMode, branchName, actualBranch, prNumber, owner, repo, tempDir, formatAligned, log: write, $ }) {
  const log = safeLogger(write);
  await log('');
  await log(`${formatAligned('❌', isContinueMode ? 'BRANCH CHECKOUT FAILED' : 'BRANCH CREATION FAILED', '')}`, {
    level: 'error',
  });
  await log('');
  await log('  🔍 What happened:');
  if (isContinueMode) {
    await log("     Git checkout command didn't switch to the PR branch.");
  } else {
    await log("     Git checkout -b command didn't create or switch to the branch.");
  }
  if (owner && repo) {
    await log(`     Repository: ${hostingRepositoryUrl(owner, repo)}`);
    if (prNumber) {
      await log(`     Pull Request: ${hostingPullUrl(owner, repo, prNumber)}`);
    }
  }
  await log('');
  await log('  📊 Branch status:');
  await log(`     Expected branch: ${branchName}`);
  await log(`     Currently on: ${actualBranch || '(unknown)'}`);
  await log('');

  // Show all branches to help debug
  let allBranchesResult;
  try {
    allBranchesResult = await $({ ...QUIET_PROBE, cwd: tempDir, signal: AbortSignal.timeout(15000) })`git branch -a`;
  } catch (error) {
    reportError(error, { context: 'branch_verification', operation: 'list_branches' });
  }
  if (completeGitOutput(allBranchesResult)) {
    await log('  🌿 Available branches:');
    for (const line of setupDiagnostic(allBranchesResult.stdout.toString()).split('\n')) {
      if (line.trim()) await log(`     ${line}`);
    }
    await log('');
  } else {
    await log('  Could not verify local branch list.');
  }

  if (isContinueMode) {
    await log('  💡 This might mean:');
    await log("     • PR branch doesn't exist on remote");
    await log('     • Branch name mismatch');
    await log('     • Network/permission issues');
    await log('');
    await log('  🔧 How to fix:');
    await log(`     1. Check PR details: gh pr view ${prNumber} --repo ${owner}/${repo}`);
    await log(`     2. List remote branches: cd ${shellQuote(tempDir)} && git branch -r`);
    await log(`     3. Try manual checkout: cd ${shellQuote(tempDir)} && git checkout ${shellQuote(branchName)}`);
  } else {
    await log('  💡 This is unusual. Possible causes:');
    await log('     • Git version incompatibility');
    await log('     • File system permissions issue');
    await log('     • Repository corruption');
    await log('');
    await log('  🔧 How to fix:');
    await log('     1. Try creating the branch manually:');
    await log(`        cd ${shellQuote(tempDir)}`);
    await log(`        git checkout -b ${shellQuote(branchName)}`);
    await log('     ');
    await log('     2. If that fails, try two-step approach:');
    await log(`        cd ${shellQuote(tempDir)}`);
    await log(`        git branch ${shellQuote(branchName)}`);
    await log(`        git checkout ${shellQuote(branchName)}`);
    await log('     ');
    await log('     3. Check your git version:');
    await log('        git --version');
  }
  await log('');
  await log(`  📂 Working directory: ${tempDir}`);
  await log('');
}
