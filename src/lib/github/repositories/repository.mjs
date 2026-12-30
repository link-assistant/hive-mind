#!/usr/bin/env node
import { checkoutProgress } from '../../cli/solve/checkout-progress.mjs';
import { emitSolveProgress } from '../../cli/solve/progress.mjs';
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { currentHost, repositoryUrl as hostingRepositoryUrl } from '../../git-hosting/context.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';
import { isPrepareOnly } from '../../formal-ai/index.mjs';

// Repository management module for solve command
// Extracted from solve.mjs to keep files under 1500 lines
// Use use-m to dynamically import modules for cross-runtime compatibility
// Check if use is already defined globally (when imported from solve.mjs)
// If not, fetch it (when running standalone)
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const use = globalThis.use;

// Use command-stream for consistent $ behavior; wrap with rate-limit retry (#1726)
import { routeClone } from '../../git-hosting/routing.mjs';
import { ghWithRateLimitRetry, wrapDollarWithGhRetry } from '../rate-limit.mjs';
const { QUIET_PROBE } = await import('../../runtime/quiet-probe.mjs'); // issue #2130: keep read-only probe payloads out of the attached log
const $ = wrapDollarWithGhRetry((await use('command-stream')).$);
const os = (await use('os')).default;
const path = (await use('path')).default;
const fs = (await use('fs')).promises;
// Import shared library functions
const lib = await import('../../../lib.mjs');
// Import Sentry integration
const sentryLib = await import('../../telemetry/sentry.mjs');
const { reportError } = sentryLib;

const { log, formatAligned } = lib;
// Import exit handler
import { safeExit } from '../../runtime/exit-handler.mjs';
import { ensureAiToolScratchIgnored } from '../../agents/ai-tool-scratch.mjs';
import { forkDestination, forkRepositoryName, namespaceOf, parseForkFullNameFromGhOutput } from './repository-names.mjs';
import { checkReplacementRepositoryBranchSafety } from '../../cli/solve/repository-safety.mjs';
import { buildForkReplacementBlockedReason, buildForkReplacementSafetyCheckDescription } from '../../cli/solve/repository-recovery-message.mjs';
// Issue #2192: GitHub throttles *anonymous* git downloads; a token must be sent
// preemptively (a credential helper is never consulted for a public repository).
import { GIT_AUTH_TRANSPORT_DISABLE, ensureAuthenticatedGitTransport } from './git-auth-transport.mjs';

// Import GitHub utilities for permission checks
import * as githubLib from '../index.mjs';
const { checkRepositoryWritePermission } = githubLib;
// Issue #1625: centralized markers + tracked posting.
const { REPOSITORY_INITIALIZATION_REQUIRED_MARKER, findCommentWithMarker, postTrackedComment } = await import('../comments/tool-comments.mjs');
// Get root repository (fork source or self), or null if inaccessible
export const getRootRepository = async (owner, repo) => {
  try {
    const result = await quietProbe($)`gh api repos/${owner}/${repo} --jq '{fork: .fork, source: .source.full_name}' 2>&1`;
    checkSetupTransfer(result, 'repository lookup');
    if (result.code !== 0) return null;

    const repoInfo = JSON.parse(result.stdout.toString().trim());
    return repoInfo.fork && repoInfo.source ? repoInfo.source : `${owner}/${repo}`;
  } catch (error) {
    if (error instanceof RepositorySetupError) throw error;
    reportError(error, { context: 'get_root_repository', owner, repo, operation: 'determine_fork_root' });
    return null;
  }
};
// Check if current user has a fork of the given root repository
export const checkExistingForkOfRoot = async rootRepo => {
  try {
    const userResult = await $(QUIET_PROBE)`gh api user --jq .login`;
    checkSetupTransfer(userResult, 'fork owner lookup');
    if (userResult.code !== 0) return null;
    const currentUser = forkDestination(userResult.stdout.toString().trim());
    // Issue #2119: build the jq expression in JS. Its double quotes belong to jq,
    // not to the shell, and command-stream quotes interpolated values itself - so
    // interpolating inside the quotes would leak shell quotes into the comparison.
    const forkFilter = `.[] | select(.owner.login == ${JSON.stringify(currentUser)}) | .full_name`;
    // Issue #2135: `mirror: false` - see the fork-name lookup below.
    const forksResult = await $(QUIET_PROBE)`gh api repos/${rootRepo}/forks --paginate --jq ${forkFilter}`;
    checkSetupTransfer(forksResult, 'fork lookup');
    if (forksResult.code !== 0) return null;

    const forks = forksResult.stdout
      .toString()
      .trim()
      .split('\n')
      .filter(f => f);
    return forks.length > 0 ? forks[0] : null;
  } catch (error) {
    if (error instanceof RepositorySetupError) throw error;
    reportError(error, { context: 'check_existing_fork_of_root', rootRepo, operation: 'search_user_forks' });
    return null;
  }
};
/**
 * Validate that a fork's parent matches the expected upstream repository.
 * This prevents issues where a fork was created from an intermediate fork (fork of a fork)
 * instead of directly from the intended upstream repository.
 *
 * Issue #1311: Added retry logic for transient network errors (TCP timeouts, etc.)
 *
 * @param {string} forkRepo - The fork repository to validate (e.g., "user/repo")
 * @param {string} expectedUpstream - The expected upstream repository (e.g., "owner/repo")
 * @returns {Promise<{isValid: boolean, isFork: boolean, parent: string|null, source: string|null, error: string|null, isNetworkError?: boolean}>}
 */
export const validateForkParent = async (forkRepo, expectedUpstream) => {
  // The wrapped gh executor owns the entire network window (#1311, #4419).
  const networkErr = msg => ({ isValid: false, isFork: false, parent: null, source: null, error: msg, isNetworkError: true });

  try {
    const forkInfoResult = await quietProbe($)`gh api repos/${forkRepo} --jq '{fork: .fork, parent: .parent.full_name, source: .source.full_name}'`;
    // Check for network errors in non-zero exit code
    if (forkInfoResult.code !== 0) {
      if (describeTransientError(forkInfoResult, { truncatedReplyIsTransient: true }).transient) return networkErr(setupDiagnostic(forkInfoResult));
      return { isValid: false, isFork: false, parent: null, source: null, error: `Failed to get fork info for ${forkRepo}` };
    }

    const forkInfo = JSON.parse(forkInfoResult.stdout.toString().trim());
    const isFork = forkInfo.fork === true;
    const parent = forkInfo.parent || null;
    const source = forkInfo.source || null;
    // If not a fork at all, it's invalid for our purposes
    if (!isFork) {
      return { isValid: false, isFork: false, parent: null, source: null, error: `Repository ${forkRepo} is not a GitHub fork` };
    }

    // The fork's PARENT (immediate upstream) should match expectedUpstream
    // The SOURCE (ultimate root) is also acceptable as it indicates the fork is part of the correct hierarchy
    const parentMatches = parent === expectedUpstream;
    const sourceMatches = source === expectedUpstream;
    if (parentMatches) {
      return { isValid: true, isFork: true, parent, source, error: null };
    }

    // Special case: source matches but parent doesn't - fork was made from an intermediate fork
    // For issue #967, this is the problematic case we want to catch
    if (sourceMatches && !parentMatches) {
      return { isValid: false, isFork: true, parent, source, error: `Fork ${forkRepo} was created from ${parent} (intermediate fork), not directly from ${expectedUpstream}. This can cause pull requests to include unexpected commits from the intermediate fork.` };
    }
    // Neither parent nor source matches - completely different repository tree
    return { isValid: false, isFork: true, parent, source, error: `Fork ${forkRepo} is from a different repository tree (parent: ${parent}, source: ${source}) and cannot be used with ${expectedUpstream}` };
  } catch (error) {
    if (describeTransientError(error).transient) return networkErr(setupDiagnostic(error));
    reportError(error, { context: 'validate_fork_parent', forkRepo, expectedUpstream, operation: 'check_fork_hierarchy' });
    return { isValid: false, isFork: false, parent: null, source: null, error: `Error validating fork parent: ${error.message}` };
  }
};
/**
 * Build workspace directory name according to the specification:
 * /tmp/hive-mind-solve-gh-{owner}/{repo}-issue-{issueNumber}-workspace-{timestamp}
 *
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number|string} issueNumber - Issue number
 * @param {number} timestamp - Unix timestamp
 * @returns {string} The workspace directory path
 */
export const buildWorkspacePath = (owner, repo, issueNumber, timestamp) => {
  // Format: /tmp/hive-mind-solve-gh-{owner}/{repo}-issue-{issueNumber}-workspace-{timestamp}
  const baseDir = path.join(os.tmpdir(), `hive-mind-solve-gh-${owner}`);
  const workspaceDir = path.join(baseDir, `${repo}-issue-${issueNumber}-workspace-${timestamp}`);
  return workspaceDir;
};

// Create or find temporary directory for cloning the repository
// When --enable-workspaces is used, creates:
//   {workspace}/repository - for the cloned repo
//   {workspace}/tmp - for temp files, logs, downloads
// When --working-directory is used, uses the specified directory (creates if needed)
export const setupTempDirectory = async (argv, workspaceInfo = null) => {
  let tempDir;
  let workspaceTmpDir = null;
  let isResuming = argv.resume;
  // needsClone indicates if the repository needs to be cloned into the directory
  // This is true when: new directory is created, or existing directory is empty
  let needsClone = true;
  // Check if workspace mode should be enabled (works with all tools)
  const useWorkspaces = argv.enableWorkspaces;

  // Priority 1: --working-directory option takes precedence over all other directory selection
  // This is essential for --resume to work correctly with Claude Code sessions,
  // because Claude Code stores sessions by working directory path, not session ID alone
  if (argv.workingDirectory) {
    tempDir = path.resolve(argv.workingDirectory);
    // Check if directory exists
    try {
      const stat = await fs.stat(tempDir);
      if (stat.isDirectory()) {
        // Directory exists - check if it contains a git repository
        try {
          await fs.access(path.join(tempDir, '.git'));
          // Git repository exists - no need to clone
          needsClone = false;
          await log(`\n${formatAligned('📂', 'Working directory:', tempDir)}`);
          await log(formatAligned('', 'Status:', 'Using existing repository', 2));
          if (isResuming) {
            await log(formatAligned('', 'Session:', `Resuming ${argv.resume}`, 2));
          }
        } catch {
          // No .git directory - directory is empty or doesn't have a repo, will clone
          await log(`\n${formatAligned('📂', 'Working directory:', tempDir)}`);
          await log(formatAligned('', 'Status:', 'Directory exists but no repository - will clone', 2));
        }
      }
    } catch {
      // Directory doesn't exist - create it
      await fs.mkdir(tempDir, { recursive: true });
      await log(`\n${formatAligned('📂', 'Working directory:', tempDir)}`);
      await log(formatAligned('', 'Status:', 'Created new directory - will clone repository', 2));
    }

    return { tempDir, workspaceTmpDir, isResuming, needsClone };
  }
  if (isResuming) {
    // Tool rollouts belong to the tool, never to the installed solve directory.
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gh-issue-solver-resume-'));
    await log(`Creating temporary directory for resumed session: ${tempDir}`);
  } else if (useWorkspaces && workspaceInfo) {
    // Workspace mode: create structured workspace with repository/ and tmp/ subdirectories
    const { owner, repo, issueNumber } = workspaceInfo;
    const timestamp = Date.now();
    const workspaceDir = buildWorkspacePath(owner, repo, issueNumber, timestamp);

    // Create the workspace structure:
    // {workspace}/repository - where the repo will be cloned
    // {workspace}/tmp - for temp files, logs, command outputs
    const repoDir = path.join(workspaceDir, 'repository');
    workspaceTmpDir = path.join(workspaceDir, 'tmp');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(workspaceTmpDir, { recursive: true });

    tempDir = repoDir;
    await log(`\n${formatAligned('📂', 'Workspace mode:', 'ENABLED')}`);
    await log(formatAligned('', 'Workspace root:', workspaceDir, 2));
    await log(formatAligned('', 'Repository dir:', repoDir, 2));
    await log(formatAligned('', 'Temp dir:', workspaceTmpDir, 2));
  } else {
    tempDir = path.join(os.tmpdir(), `gh-issue-solver-${Date.now()}`);
    await fs.mkdir(tempDir, { recursive: true });
    await log(`\nCreating temporary directory: ${tempDir}`);
  }

  return { tempDir, workspaceTmpDir, isResuming, needsClone };
};
// Try to initialize an empty repository by creating a simple README.md
// This makes the repository forkable and allows branch creation
// Exported for use in lib/github/repositories/repo-setup.mjs (direct access path for empty repos)
export const tryInitializeEmptyRepository = async (owner, repo) => {
  try {
    await log(`${formatAligned('🔧', 'Auto-fix:', 'Attempting to initialize empty repository...')}`);

    // Check write access before attempting to create files
    await log(`${formatAligned('', '', 'Checking repository write access...')}`);
    const hasWriteAccess = await checkRepositoryWritePermission(owner, repo, { initializingEmptyRepository: true });
    if (!hasWriteAccess) {
      await log(`${formatAligned('❌', 'No access:', 'You do not have write access to this repository')}`);
      await log(`${formatAligned('', '', 'Cannot initialize empty repository without write access')}`);
      return false;
    }

    await log(`${formatAligned('', '', 'Creating a simple README.md to make repository forkable')}`);
    // Get repository description to include in README
    const repoInfoResult = await quietProbe($)`gh api repos/${owner}/${repo} --jq '{description: .description}'`;
    let description = '';
    if (repoInfoResult.code === 0) {
      try {
        const repoInfo = JSON.parse(repoInfoResult.stdout.toString().trim());
        description = repoInfo.description || '';
      } catch {
        // If parsing fails, continue with empty description
      }
    }

    // Create README content with repository name and description (if available)
    let readmeContent = `# ${repo}\n`;
    if (description) {
      readmeContent += `\n${description}\n`;
    }
    const base64Content = Buffer.from(readmeContent).toString('base64');
    // Try to create README.md using GitHub API
    // Issue #2119: `--field content="${base64Content}"` would leak literal quotes
    // into the field value as soon as command-stream decides the value needs
    // quoting, so the whole `key=value` token is built in JS instead.
    const contentField = `content=${base64Content}`;
    const createResult = await $`gh api repos/${owner}/${repo}/contents/README.md --method PUT --silent \
      --field message=${'Initialize repository with README'} \
      --field ${contentField} 2>&1`;
    if (createResult.code === 0) {
      await log(`${formatAligned('✅', 'Success:', 'README.md created successfully')}`);
      await log(`${formatAligned('', '', 'Repository is now forkable, retrying fork creation...')}`);
      return true;
    } else {
      const errorOutput = createResult.stdout.toString() + createResult.stderr.toString();
      // Check if it's a permission error
      if (errorOutput.includes('403') || errorOutput.includes('Forbidden') || errorOutput.includes('not have permission') || errorOutput.includes('Resource not accessible')) {
        await log(`${formatAligned('❌', 'No access:', 'You do not have write access to this repository')}`);
        return false;
      } else {
        await log(`${formatAligned('❌', 'Failed:', 'Could not create README.md')}`);
        await log(`   Error: ${errorOutput.split('\n')[0]}`);
        return false;
      }
    }
  } catch (error) {
    reportError(error, {
      context: 'initialize_empty_repository',
      owner,
      repo,
      operation: 'create_readme',
    });
    await log(`${formatAligned('❌', 'Error:', 'Failed to initialize repository')}`);
    return false;
  }
};

// Handle fork creation and repository setup
export const setupRepository = async (argv, owner, repo, forkOwner = null, issueUrl = null, forkRepoName = null) => {
  let repoToClone = `${owner}/${repo}`;
  let forkedRepo = null;
  let upstreamRemote = null;
  const prepareOnly = isPrepareOnly(argv);
  // Priority 1: Check --fork flag first (user explicitly wants to use their own fork)
  // This takes precedence over forkOwner to avoid trying to access someone else's fork
  if (argv.fork && !(prepareOnly && forkOwner)) {
    await log(`\n${formatAligned('🍴', 'Fork mode:', 'ENABLED')}`);
    await log(`${formatAligned('', 'Checking fork status...', '')}\n`);

    // Get current user (issue #1536: retry on transient network errors)
    const userResult = await $(QUIET_PROBE)`gh api user --jq .login`;
    if (userResult.code !== 0) {
      await log(`${formatAligned('❌', 'Error:', 'Failed to get current user')}`);
      await safeExit(1, repositoryFailure('user lookup', userResult));
    }
    const currentUser = forkDestination(userResult.stdout.toString().trim());
    // Check if user owns the repository (Issue #1206)
    // GitHub doesn't allow forking your own repositories and returns HTTP 403
    // When --fork is explicitly used, fail with a clear error and suggest --auto-fork
    if (prepareOnly && currentUser === owner) return { repoToClone, forkedRepo, upstreamRemote, prForkOwner: forkOwner };
    if (currentHost().name !== 'github') {
      if (currentUser === owner && !argv.prefixForkNameWithOwnerName) {
        const reason = `The fork destination matches ${owner}/${repo}. Choose another namespace, use --prefix-fork-name-with-owner-name or use --auto-fork.`;
        await log(reason, { level: 'error' });
        return safeExit(1, reason);
      }
    } else if (currentUser === owner) {
      await log('');
      await log(`${formatAligned('❌', 'CANNOT FORK OWN REPOSITORY', '')}`, { level: 'error' });
      await log('');
      await log('  🔍 What happened:');
      await log(`     You are the owner of ${owner}/${repo}`);
      await log('     GitHub does not allow forking your own repositories (returns HTTP 403)');
      await log('');
      await log('  💡 Solutions:');
      await log('');
      await log('     Option 1: Use --auto-fork instead of --fork');
      await log('        --auto-fork automatically detects ownership and works directly');
      await log('        on the repository when you have write access, without forking.');
      await log(`        Example: solve "${issueUrl || `${hostingRepositoryUrl(owner, repo)}/issues/<number>`}" --auto-fork`);
      await log('');
      await log('     Option 2: Work directly on the repository without forking');
      await log(`        Example: solve "${issueUrl || `${hostingRepositoryUrl(owner, repo)}/issues/<number>`}"`);
      await log('');
      await safeExit(1, 'Cannot fork own repository - use --auto-fork or remove --fork flag');
    }

    // Check for fork conflicts (Issue #344)
    // Detect if we're trying to fork a repository that shares the same root
    // as an existing fork we already have
    await log(`${formatAligned('🔍', 'Detecting fork conflicts...', '')}`);
    const rootRepo = prepareOnly || currentHost().name !== 'github' ? null : await getRootRepository(owner, repo);
    if (rootRepo) {
      const existingFork = await checkExistingForkOfRoot(rootRepo);

      if (existingFork) {
        const existingForkOwner = namespaceOf(existingFork);
        if (existingForkOwner === currentUser) {
          const targetRepo = `${owner}/${repo}`;
          const targetIsRoot = targetRepo === rootRepo;

          if (!targetIsRoot) {
            await log('');
            await log(`${formatAligned('❌', 'FORK CONFLICT DETECTED', '')}`, { level: 'error' });
            await log('');
            await log('  🔍 What happened:');
            await log(`     You are trying to fork ${targetRepo}`);
            await log(`     But you already have a fork of ${rootRepo}: ${existingFork}`);
            await log("     GitHub doesn't allow multiple forks of the same root repository");
            await log('');
            await log('  📦 Root repository analysis:');
            await log(`     • Target repository: ${targetRepo}`);
            await log(`     • Root repository: ${rootRepo}`);
            await log(`     • Your existing fork: ${existingFork}`);
            await log('');
            await log('  ⚠️  Why this is a problem:');
            await log('     GitHub treats forks hierarchically. When you fork a repository,');
            await log('     GitHub tracks the original source repository. If you try to fork');
            await log('     a different fork of the same source, GitHub will silently use your');
            await log('     existing fork instead, causing PRs to be created in the wrong place.');
            await log('');
            await log('  💡 How to fix:');
            await log(`     1. Delete your existing fork: gh repo delete ${existingFork}`);
            await log(`     2. Then run this command again to fork ${targetRepo}`);
            await log('');
            await log('  ℹ️  Alternative:');
            await log(`     If you want to work on ${targetRepo}, you can work directly`);
            await log('     on that repository without forking (if you have write access).');
            await log('');
            await safeExit(1, 'Repository setup failed due to fork conflict');
          }
        }
      }
      await log(`${formatAligned('✅', 'No fork conflict:', 'Safe to proceed')}`);
    } else if (!prepareOnly) {
      await log(`${formatAligned('⚠️', 'Warning:', 'Could not determine root repository')}`);
    }

    // Check if fork already exists
    // GitHub may create forks with different names to avoid conflicts
    // Try standard name first: currentUser/repo
    // If --prefix-fork-name-with-owner-name is enabled, prefer owner-repo format
    let existingForkName = null;
    const standardForkName = `${currentUser}/${repo}`;
    const prefixedForkName = `${currentUser}/${forkRepositoryName(owner, repo, true)}`;
    // Determine expected fork name based on --prefix-fork-name-with-owner-name option
    const expectedForkName = argv.prefixForkNameWithOwnerName ? prefixedForkName : standardForkName;
    const alternateForkName = argv.prefixForkNameWithOwnerName ? standardForkName : prefixedForkName;

    let forkCheckResult = await quietProbe($)`gh repo view ${expectedForkName} --json name`;
    checkSetupTransfer(forkCheckResult, 'fork lookup');
    if (forkCheckResult.code === 0) {
      existingForkName = expectedForkName;
    } else if (!argv.prefixForkNameWithOwnerName) {
      // Only check alternate name if NOT using --prefix-fork-name-with-owner-name
      // When the option is enabled, we ONLY want to use/create the prefixed fork
      // This prevents falling back to an existing standard fork which would cause
      // Compare API 404 errors since branches are in different fork repositories
      forkCheckResult = await quietProbe($)`gh repo view ${alternateForkName} --json name`;
      checkSetupTransfer(forkCheckResult, 'fork lookup');
      if (forkCheckResult.code === 0) {
        existingForkName = alternateForkName;
      }
    } else if (alternateForkName !== `${owner}/${repo}`) {
      // Check if alternate (standard) fork exists when prefix option is enabled
      // If it does, warn user since we won't be using it
      const standardForkCheck = await quietProbe($)`gh repo view ${alternateForkName} --json name`;
      if (standardForkCheck.code === 0) {
        await log(`${formatAligned('ℹ️', 'Note:', `Standard fork ${alternateForkName} exists but won't be used`)}`);
        await log(`   Creating prefixed fork ${expectedForkName} instead (--prefix-fork-name-with-owner-name enabled)`);
      }
    }
    if (existingForkName) {
      // Fork exists - validate that its parent matches the expected upstream
      await log(`${formatAligned('✅', 'Fork exists:', existingForkName)}`);
      await log(`${formatAligned('🔍', 'Validating fork parent...', '')}`);

      const forkValidation = await validateForkParent(existingForkName, `${owner}/${repo}`);
      if (forkValidation.isValid) {
        // Fork is valid — use it
        await log(`${formatAligned('✅', 'Fork parent validated:', `${forkValidation.parent}`)}`);
        repoToClone = existingForkName;
        forkedRepo = existingForkName;
        upstreamRemote = `${owner}/${repo}`;
      } else if (prepareOnly) {
        await log(`🧪 Dry run: using ${repoToClone} because the fork could not be validated.`, { verbose: true });
        return { repoToClone, forkedRepo, upstreamRemote, prForkOwner: forkOwner };
      } else if (forkValidation.isNetworkError) {
        // Issue #1311: Handle network errors separately from fork mismatch errors
        await log('');
        await log(`${formatAligned('❌', 'NETWORK ERROR DURING FORK VALIDATION', '')}`, { level: 'error' });
        await log('');
        await log('  🔍 What happened:');
        await log(`     Failed to connect to GitHub API while validating fork.`);
        await log(`     Error: ${forkValidation.error}`);
        await log('');
        await log('  💡 This is likely a temporary network issue. You can:');
        await log('     1. Wait a moment and try again');
        await log('     2. Check your internet connection');
        await log('     3. Check GitHub status: https://www.githubstatus.com/');
        await log('');
        await log('     Or use --no-fork to skip fork validation if you have write access.');
        await log('');
        await safeExit(1, repositoryFailure('fork validation', forkValidation.error, true));
      } else if (currentHost().name !== 'github') {
        // A shared workspace can contain an unrelated project with this
        // slug. GitHub's detached-fork recovery cannot establish ownership.
        const reason = `Cannot confirm that ${existingForkName} is a fork of ${owner}/${repo}. Choose a different fork destination or use --prefix-fork-name-with-owner-name.`;
        await log(reason, { level: 'error' });
        return safeExit(1, reason);
      } else {
        // Issue #1518: Auto-recovery — delete non-fork/mismatched repo and re-fork, but only if no commits would be lost
        await log('');
        await log(`${formatAligned('⚠️', 'FORK PARENT MISMATCH DETECTED', '')}`, { level: 'warning' });
        const detail = !forkValidation.isFork ? `Repository ${existingForkName} is NOT a GitHub fork (see issue #1518)` : `Fork ${existingForkName} was created from ${forkValidation.parent} instead of ${owner}/${repo} (see issue #967)`;
        const relationshipDescription = !forkValidation.isFork ? `${existingForkName} is not a GitHub fork of ${owner}/${repo}.` : `${existingForkName} is a GitHub fork of ${forkValidation.parent || 'unknown parent'}, not ${owner}/${repo}.`;
        await log(`${formatAligned('', '', detail)}`);
        await log(`${formatAligned('', '', `Fork parent: ${forkValidation.parent || 'N/A (not a fork)'}, source: ${forkValidation.source || 'N/A'}, expected: ${owner}/${repo}`)}`);
        // Safety check: compare commits before deleting to avoid data loss.
        // GitHub compare only answers for fork-network refs, so a local Git
        // fallback checks every replacement branch tip before deletion.
        await log(`${formatAligned('🔍', 'Safety check:', 'Comparing default branch against upstream...')}`);
        let safeToDelete = false;
        let safetyCheckDescription = buildForkReplacementSafetyCheckDescription();
        let shouldRunBranchReachabilityCheck = false;
        let likelyDetachedFork = false;
        try {
          const cmp = await quietProbe($)`gh api repos/${owner}/${repo}/compare/${owner}:HEAD...${existingForkName.split('/')[0]}:HEAD --paginate --jq '.ahead_by' 2>&1`;
          const aheadBy = parseInt(cmp.stdout.toString().trim(), 10);
          if (cmp.code === 0 && aheadBy === 0) {
            await log(`${formatAligned('✅', 'Default branch:', 'No additional commits in replacement repository')}`);
            shouldRunBranchReachabilityCheck = true;
          } else if (cmp.code === 0) {
            safetyCheckDescription = buildForkReplacementSafetyCheckDescription({ aheadBy });
            if (Number.isFinite(aheadBy)) {
              await log(`${formatAligned('⚠️', 'UNSAFE:', `Default branch has ${aheadBy} commit(s) ahead of upstream that would be lost`)}`, { level: 'warning' });
            } else {
              await log(`${formatAligned('⚠️', 'Compare unclear:', 'GitHub compare did not return a numeric ahead_by value')}`, { level: 'warning' });
              shouldRunBranchReachabilityCheck = true;
            }
          } else {
            const compareOutput = (cmp.stderr?.toString() || '') + (cmp.stdout?.toString() || '');
            safetyCheckDescription = buildForkReplacementSafetyCheckDescription({ compareFailureOutput: compareOutput });
            await log(`${formatAligned('⚠️', 'Compare failed:', compareOutput.split('\n')[0])}`, { level: 'warning' });
            shouldRunBranchReachabilityCheck = true;
          }
        } catch (e) {
          safetyCheckDescription = buildForkReplacementSafetyCheckDescription({ compareFailureOutput: e.message });
          await log(`${formatAligned('⚠️', 'Compare error:', e.message)}`, { level: 'warning' });
          shouldRunBranchReachabilityCheck = true;
        }

        if (shouldRunBranchReachabilityCheck) {
          await log(`${formatAligned('🔍', 'Safety check:', 'Checking all replacement branches against upstream refs...')}`);
          const branchSafety = await checkReplacementRepositoryBranchSafety({
            $,
            owner,
            repo,
            existingRepository: existingForkName,
          });
          safetyCheckDescription = branchSafety.safetyCheckDescription;
          likelyDetachedFork = Boolean(branchSafety.likelyDetachedFork);
          if (likelyDetachedFork) {
            await log(`${formatAligned('🔗', 'Detached fork:', `${existingForkName} shares history with ${owner}/${repo} but is not a GitHub fork — this matches a fork detached by a private/public visibility change`)}`);
          }

          if (branchSafety.safeToDelete) {
            await log(`${formatAligned('✅', 'Safe to delete:', `All ${branchSafety.branchCount} replacement branch tip(s) are reachable from upstream`)}`);
            safeToDelete = true;
          } else if (branchSafety.uniqueBranches.length > 0) {
            await log(`${formatAligned('⚠️', 'UNSAFE:', `${branchSafety.uniqueBranches.length} replacement branch tip(s) have commits not reachable from upstream`)}`, { level: 'warning' });
            for (const branch of branchSafety.uniqueBranches.slice(0, 3)) {
              await log(`${formatAligned('', '', `${branch.ref}: ${branch.uniqueCommitCount} commit(s), ${branch.sha.slice(0, 12)} ${branch.subject || ''}`)}`, { level: 'warning' });
            }
          } else {
            await log(`${formatAligned('⚠️', 'Branch check failed:', safetyCheckDescription)}`, { level: 'warning' });
          }
        }
        if (!safeToDelete) {
          if (argv.allowForceNonForkRepositoryDeletion) {
            // Force flag set — proceed with deletion despite the failed safety check.
            await log(`${formatAligned('⚠️', 'Force deletion ENABLED:', '--allow-force-non-fork-repository-deletion — proceeding despite potential data loss')}`, { level: 'warning' });
          } else {
            if (likelyDetachedFork) {
              await log(`  🔗 Recover without deletion: ask GitHub Support to re-attach ${existingForkName} to ${owner}/${repo} at https://support.github.com/request/fork ("Attach, detach or reroute forks")`);
            }
            await log(`  💡 Manual fix required: back up work, then: gh repo delete ${existingForkName} --yes`);
            await log(`     Then run this command again to create a proper fork of ${owner}/${repo}`);
            await log(`  🔧 Or force deletion (DANGEROUS): solve ${argv.url || argv['issue-url'] || argv._[0] || '<issue-url>'} --allow-force-non-fork-repository-deletion`);
            await safeExit(
              1,
              buildForkReplacementBlockedReason({
                existingRepository: existingForkName,
                expectedUpstream: `${owner}/${repo}`,
                relationshipDescription,
                safetyCheckDescription,
                likelyDetachedFork,
              })
            );
          }
        }
        await log(`${formatAligned('🔄', 'Auto-recovery:', 'Deleting non-fork repository and creating fresh fork...')}`);
        const deleteResult = await $`gh repo delete ${existingForkName} --yes 2>&1`;
        if (deleteResult.code !== 0) {
          const delOut = (deleteResult.stderr?.toString() || '') + (deleteResult.stdout?.toString() || '');
          await log(`${formatAligned('❌', 'Delete failed:', delOut.split('\n')[0])}`, { level: 'error' });
          await log(/delete_repo/i.test(delOut) || (/HTTP 403/.test(delOut) && /admin rights/i.test(delOut)) ? `  💡 Token missing "delete_repo" scope. Hive Mind does not request it by default. Admin fix: gh auth refresh -h github.com -s delete_repo\n  🔧 Or no-scope alternative: gh repo rename ${existingForkName} ${existingForkName.split('/')[1]}-old (or gh repo archive ${existingForkName} --yes), then re-run with --prefix-fork-name-with-owner-name` : `  💡 Manual fix: gh repo delete ${existingForkName} --yes, then re-run`); // Issue #1651
          if (argv.verbose) await log(`${formatAligned('🔧', 'Full delete output:', delOut.trim())}`);
          await safeExit(1, `Auto-recovery failed - ask the fork owner or Hive Mind administrator to delete, rename, or archive ${existingForkName}`);
        }
        await log(`${formatAligned('✅', 'Deleted:', existingForkName)}`);
        existingForkName = null; // Fall through to fork creation below
      }
    }
    if (!existingForkName) {
      if (prepareOnly) {
        await log(`🧪 Dry run: using ${repoToClone} while a personal fork is unavailable.`, { verbose: true });
        return { repoToClone, forkedRepo, upstreamRemote, prForkOwner: forkOwner };
      }
      // Need to create fork with retry logic for concurrent scenarios
      await log(`${formatAligned('🔄', 'Creating fork...', '')}`);
      const maxForkRetries = 5;
      const baseDelay = 2000; // Start with 2 seconds
      let forkCreated = false;
      let forkExists = false;

      // Determine the expected fork name based on --prefix-fork-name-with-owner-name option
      const defaultForkName = forkRepositoryName(owner, repo, argv.prefixForkNameWithOwnerName);
      let actualForkName = `${currentUser}/${defaultForkName}`;
      for (let attempt = 1; attempt <= maxForkRetries; attempt++) {
        let forkResult;
        // Issue #1518: Log the exact fork command for debugging non-fork creation scenarios
        if (argv.verbose) await log(`${formatAligned('🔧', 'Fork command:', argv.prefixForkNameWithOwnerName ? `gh repo fork ${owner}/${repo} --fork-name ${forkRepositoryName(owner, repo, true)} --clone=false` : `gh repo fork ${owner}/${repo} --clone=false`)}`);
        if (argv.prefixForkNameWithOwnerName) {
          forkResult = await $`gh repo fork ${owner}/${repo} --fork-name ${forkRepositoryName(owner, repo, true)} --clone=false 2>&1`;
        } else {
          forkResult = await $`gh repo fork ${owner}/${repo} --clone=false 2>&1`;
        }

        checkSetupTransfer(forkResult, 'fork creation');
        // Always capture output to parse actual fork name
        const forkOutput = (forkResult.stderr?.toString() ? forkResult.stderr.toString() : '') + (forkResult.stdout?.toString() ? forkResult.stdout.toString() : '');
        if (argv.verbose) await log(`${formatAligned('🔧', 'Fork output:', forkOutput.split('\n')[0] || '(empty)')}`); // Issue #1518
        // Parse actual fork name from output (e.g., "konard/netkeep80-jsonRVM already exists")
        // Issue #1819: repository names can contain dots, such as "*.github.io".
        const parsedForkName = parseForkFullNameFromGhOutput(forkOutput);
        if (parsedForkName) {
          actualForkName = parsedForkName;
        }
        if (forkResult.code === 0) {
          // Fork successfully created or already exists
          if (forkOutput.includes('already exists')) {
            await log(`${formatAligned('ℹ️', 'Fork exists:', actualForkName)}`);
            forkExists = true;
          } else {
            await log(`${formatAligned('✅', 'Fork created:', actualForkName)}`);
            forkCreated = true;
            forkExists = true;
          }
          break;
        } else {
          // Fork creation failed - check if it's because fork already exists
          if (forkOutput.includes('already exists') || forkOutput.includes('Name already exists') || forkOutput.includes('fork of') || forkOutput.includes('HTTP 422')) {
            // Fork already exists (likely created by another concurrent worker)
            await log(`${formatAligned('ℹ️', 'Fork exists:', actualForkName)}`);
            forkExists = true;
            break;
          }

          // Check if it's a 404 error (repository doesn't exist or insufficient permissions)
          if (forkOutput.includes('HTTP 404') || forkOutput.includes('Not Found')) {
            // 404 error - do NOT retry, this is not a transient error
            await log('');
            await log(`${formatAligned('❌', 'REPOSITORY NOT ACCESSIBLE', '')}`, { level: 'error' });
            await log('');
            await log('  🔍 What happened:');
            await log(`     Failed to access repository: ${owner}/${repo}`);
            await log('     GitHub returned HTTP 404 (Not Found)');
            await log('');
            await log('  💡 Common causes:');
            await log("     1. Repository doesn't exist or was deleted");
            await log("     2. Repository is private and you don't have access");
            await log('     3. Insufficient permissions to view the repository');
            await log('     4. Your GitHub token may lack required scopes');
            await log('');
            await log('  🔧 How to resolve:');
            await log('     Step 1: Verify the repository exists');
            await log(`            Visit: ${hostingRepositoryUrl(owner, repo)}`);
            await log('');
            await log('     Step 2: Check your GitHub permissions');
            await log('            • Are you logged in with the correct account?');
            await log('            • Do you have access to this repository?');
            await log(`            • Run: gh repo view ${owner}/${repo}`);
            await log('');
            await log('     Step 3: Verify authentication');
            await log('            • Check auth status: gh auth status');
            await log('            • Login if needed: gh auth login');
            await log('            • Ensure "repo" scope is granted');
            await log('');
            await log('     Step 4: Request access');
            await log('            • If repository is private, ask owner for access');
            await log('            • Check if you need to be added as a collaborator');
            await log('');
            await safeExit(1, 'Repository setup failed - repository not accessible (HTTP 404)');
          }
          // Check if it's an empty repository (HTTP 403) - try to auto-fix
          if (forkOutput.includes('HTTP 403') && (forkOutput.includes('Empty repositories cannot be forked') || forkOutput.includes('contains no Git content'))) {
            // Empty repository detected - try to initialize it
            await log('');
            await log(`${formatAligned('⚠️', 'EMPTY REPOSITORY', 'detected')}`, { level: 'warn' });
            await log(`${formatAligned('', '', `Repository ${owner}/${repo} contains no content`)}`);
            await log('');

            // Try to initialize the repository by creating a README.md
            const initialized = await tryInitializeEmptyRepository(owner, repo);
            if (initialized) {
              // Success! Repository is now initialized, retry fork creation
              await log('');
              await log(`${formatAligned('🔄', 'Retrying:', 'Fork creation after repository initialization...')}`);
              // Wait a moment for GitHub to process the new file
              await interruptibleDelay(2000);
              // Continue to next iteration (retry fork creation)
              continue;
            } else {
              // Failed to initialize - provide helpful suggestions
              await log('');
              await log(`${formatAligned('❌', 'Cannot proceed:', 'Unable to initialize empty repository')}`, {
                level: 'error',
              });
              await log('');
              await log('  🔍 What happened:');
              await log(`     The repository ${owner}/${repo} is empty and cannot be forked.`);
              await log("     GitHub doesn't allow forking repositories with no content.");
              await log('     Auto-fix failed: You need write access to initialize the repository.');
              await log('');
              await log('  💡 How to fix:');
              await log('     Option 1: Ask repository owner to add initial content');
              await log('              Even a simple README.md file would make the repository forkable');
              await log('');
              await log('     Option 2: Initialize and work directly on the original repository if you have write access');
              await log(`              Run: solve ${issueUrl || '<issue-url>'} --no-fork --auto-init-repository`);
              await log('');

              // Try to create a comment on the issue asking the maintainer to initialize the repository
              if (issueUrl) {
                try {
                  // Extract issue number from URL (e.g., https://github.com/owner/repo/issues/123)
                  const issueMatch = issueUrl.match(/\/issues\/(\d+)/);
                  const existingId = issueMatch ? await findCommentWithMarker({ $, owner, repo, targetNumber: issueMatch[1], marker: REPOSITORY_INITIALIZATION_REQUIRED_MARKER }) : null;
                  // Issue #3684: a repeated run does not ask a second time.
                  if (existingId) {
                    await log(`${formatAligned('ℹ️', 'Comment exists:', `Issue #${issueMatch[1]} already asks to initialize the repository (id=${existingId}); not posting again`)}`);
                  } else if (issueMatch) {
                    const issueNumber = issueMatch[1];
                    await log(`${formatAligned('💬', 'Creating comment:', 'Requesting maintainer to initialize repository...')}`);
                    const commentBody = `## ⚠️ ${REPOSITORY_INITIALIZATION_REQUIRED_MARKER}

Hello! I attempted to work on this issue, but encountered a problem:

**Issue**: The repository is empty and cannot be forked.
**Reason**: GitHub doesn't allow forking repositories with no content.

### 🔧 How to resolve:

**Option 1: Grant write access for me to initialize the repository**
You could grant write access to allow me to initialize the repository directly.

**Option 2: Initialize the repository yourself**
Please add initial content to the repository. Even a simple README.md (even if it is empty or contains just the title) file would make it possible to fork and work on this issue.

Once the repository contains at least one commit with any file, I'll be able to fork it and proceed with solving this issue.

Thank you!`;
                    const posted = await postTrackedComment({ $, owner, repo, targetNumber: issueNumber, targetType: 'issue', body: commentBody });
                    if (posted.ok) {
                      await log(`${formatAligned('✅', 'Comment created:', `Posted to issue #${issueNumber}${posted.commentId ? ` (id=${posted.commentId})` : ''}`)}`);
                    } else {
                      await log(`${formatAligned('⚠️', 'Note:', 'Could not post comment to issue (this is not critical)')}`);
                    }
                  }
                } catch {
                  // Silently ignore comment creation errors - not critical to the process
                  await log(`${formatAligned('⚠️', 'Note:', 'Could not post comment to issue (this is not critical)')}`);
                }
              }
              await safeExit(1, 'Repository setup failed - empty repository');
            }
          }

          // Check if fork was created by another worker even if error message doesn't explicitly say so
          await log(`${formatAligned('🔍', 'Checking:', 'If fork exists after failed creation attempt...')}`);
          const checkResult = await quietProbe($)`gh repo view ${actualForkName} --json name`;
          if (checkResult.code === 0) {
            // Fork exists now (created by another worker during our attempt)
            await log(`${formatAligned('✅', 'Fork found:', 'Created by another concurrent worker')}`);
            forkExists = true;
            break;
          }

          // Fork still doesn't exist and creation failed
          if (attempt < maxForkRetries) {
            const delay = baseDelay * Math.pow(2, attempt - 1); // Exponential backoff
            await log(`${formatAligned('⏳', 'Retry:', `Attempt ${attempt}/${maxForkRetries} failed, waiting ${delay / 1000}s before retry...`)}`);
            await log(`   Error: ${forkOutput.split('\n')[0]}`); // Show first line of error
            await interruptibleDelay(delay);
          } else {
            // All retries exhausted
            await log(`${formatAligned('❌', 'Error:', 'Failed to create fork after all retries')}`);
            await log(forkOutput);
            await safeExit(1, repositoryFailure('fork creation', forkOutput));
          }
        }
      }
      // If fork exists (either created or already existed), verify it's accessible
      if (forkExists) {
        await log(`${formatAligned('🔍', 'Verifying fork:', 'Checking accessibility...')}`);

        // Verify fork with retries (GitHub may need time to propagate)
        const maxVerifyRetries = 5;
        let verifyResult;
        let forkVerified = false;
        for (let attempt = 1; attempt <= maxVerifyRetries; attempt++) {
          const delay = baseDelay * Math.pow(2, attempt - 1);
          if (attempt > 1) {
            await log(`${formatAligned('⏳', 'Verifying fork:', `Attempt ${attempt}/${maxVerifyRetries} (waiting ${delay / 1000}s)...`)}`);
            await interruptibleDelay(delay);
          }

          verifyResult = await quietProbe($)`gh repo view ${actualForkName} --json name`;
          checkSetupTransfer(verifyResult, 'fork verification');
          if (verifyResult.code === 0) {
            forkVerified = true;
            await log(`${formatAligned('✅', 'Fork verified:', `${actualForkName} is accessible`)}`);
            break;
          }
        }
        if (!forkVerified) {
          await log(`${formatAligned('❌', 'Error:', 'Fork exists but not accessible after multiple retries')}`);
          await log(`${formatAligned('', 'Suggestion:', 'GitHub may be experiencing delays - try running the command again in a few minutes')}`);
          await safeExit(1, repositoryFailure('fork verification', verifyResult));
        }

        if (forkCreated) {
          // Wait a moment for fork to be fully ready
          await log(`${formatAligned('⏳', 'Waiting:', 'For fork to be fully ready...')}`);
          await interruptibleDelay(3000);
        }
        // Issue #1518: Validate fork parent after creation/discovery to detect non-fork repos early (covers concurrent worker scenarios too)
        await log(`${formatAligned('🔍', 'Validating fork parent...', '')}`);
        const pcv = await validateForkParent(actualForkName, `${owner}/${repo}`);
        if (pcv.isValid) {
          await log(`${formatAligned('✅', 'Fork parent validated:', `${pcv.parent}`)}`);
        } else if (currentHost().name !== 'github') {
          return safeExit(1, `Cannot verify the newly created fork ${actualForkName} of ${owner}/${repo}.`);
        } else if (!pcv.isNetworkError) {
          await log(`${formatAligned('⚠️', 'WARNING:', `Fork failed validation (possible gh CLI bug, see issue #1518): ${pcv.error}`)}`, { level: 'warning' });
          reportError(new Error(`Fork created as non-fork: ${pcv.error}`), { context: 'fork_creation_validation', forkRepo: actualForkName, expectedUpstream: `${owner}/${repo}`, isFork: pcv.isFork, parent: pcv.parent, source: pcv.source });
        }
      }
      repoToClone = actualForkName;
      forkedRepo = actualForkName;
      upstreamRemote = `${owner}/${repo}`;
    }
  } else if (forkOwner) {
    // Priority 2: If forkOwner is provided (from auto-continue/PR mode) and --fork was not used,
    // try to use that fork directly (only works if it's accessible)
    await log(`\n${formatAligned('🍴', 'Fork mode:', 'DETECTED from PR')}`);
    await log(`${formatAligned('', 'Fork owner:', forkOwner)}`);

    // Issue #1803: prefix flag controls fork CREATION; for lookup, trust forkRepoName from PR head data.
    const headRepoName = forkRepoName || repo;
    const standardForkName = `${forkOwner}/${headRepoName}`;
    const prefixedForkName = `${forkOwner}/${forkRepositoryName(owner, headRepoName, true)}`;
    const expectedForkName = forkRepoName ? `${forkOwner}/${forkRepoName}` : argv.prefixForkNameWithOwnerName ? prefixedForkName : standardForkName;
    const alternateForkName = forkRepoName ? null : argv.prefixForkNameWithOwnerName ? standardForkName : prefixedForkName;
    await log(`${formatAligned('✅', 'Using fork:', expectedForkName)}\n`);

    // Verify the fork exists and is accessible - try expected name first, then alternate
    await log(`${formatAligned('🔍', 'Verifying fork:', 'Checking accessibility...')}`);
    let forkCheckResult = await quietProbe($)`gh repo view ${expectedForkName} --json name`;
    checkSetupTransfer(forkCheckResult, 'fork lookup');
    let actualForkName = expectedForkName;
    if (forkCheckResult.code !== 0 && alternateForkName && !argv.prefixForkNameWithOwnerName) {
      // Only try alternate name if --prefix-fork-name-with-owner-name is off AND we're guessing
      // (forkRepoName authoritative → alternateForkName is null and no fallback is attempted).
      forkCheckResult = await quietProbe($)`gh repo view ${alternateForkName} --json name`;
      checkSetupTransfer(forkCheckResult, 'fork lookup');
      if (forkCheckResult.code === 0) {
        actualForkName = alternateForkName;
      }
    }

    if (forkCheckResult.code === 0) {
      await log(`${formatAligned('✅', 'Fork verified:', `${actualForkName} is accessible`)}`);
      // Validate fork parent before using it (prevents issue #967)
      await log(`${formatAligned('🔍', 'Validating fork parent...', '')}`);
      const forkValidation = await validateForkParent(actualForkName, `${owner}/${repo}`);

      if (!forkValidation.isValid) {
        // Issue #1311: Handle network errors separately from fork mismatch errors
        if (forkValidation.isNetworkError) {
          await log('');
          await log(`${formatAligned('⚠️', 'NETWORK ERROR DURING FORK VALIDATION', '')}`, { level: 'warning' });
          await log('');
          await log('  🔍 What happened:');
          await log(`     Failed to connect to GitHub API while validating fork.`);
          await log(`     Error: ${forkValidation.error}`);
          await log('');
          await log('  💡 This is likely a temporary network issue.');
          await log('     Continuing with the fork, but validation was skipped.');
          await log('');
          // Note: We continue here since this is someone else's fork and we can't verify it
        } else {
          // Fork parent mismatch detected
          await log('');
          await log(`${formatAligned('⚠️', 'FORK PARENT MISMATCH WARNING', '')}`, { level: 'warning' });
          await log('');
          await log('  🔍 Issue detected:');
          if (!forkValidation.isFork) {
            await log(`     The repository ${actualForkName} is NOT a GitHub fork.`);
          } else {
            await log(`     The fork ${actualForkName} was created from ${forkValidation.parent},`);
            await log(`     not directly from the target repository ${owner}/${repo}.`);
          }
          await log('');
          await log('  📦 Fork relationship:');
          await log(`     • Fork: ${actualForkName}`);
          await log(`     • Fork parent: ${forkValidation.parent || 'N/A'}`);
          await log(`     • Fork source (root): ${forkValidation.source || 'N/A'}`);
          await log(`     • Expected parent: ${owner}/${repo}`);
          await log('');
          await log('  ⚠️  This may cause pull requests to include unexpected commits.');
          await log('     Consider using --fork to create your own fork instead.');
          await log('');
          // Note: We don't exit here since this is someone else's fork and we're just using it
          // The user should be aware but can proceed (they didn't create this fork)
        }
      } else {
        await log(`${formatAligned('✅', 'Fork parent validated:', `${forkValidation.parent}`)}`);
      }
      repoToClone = actualForkName;
      forkedRepo = actualForkName;
      upstreamRemote = `${owner}/${repo}`;
    } else if (!prepareOnly) {
      await log(`${formatAligned('❌', 'Error:', 'Fork not accessible')}`);
      await log(`${formatAligned('', 'Fork tried:', expectedForkName)}`);
      await log(`${formatAligned('', 'Suggestion:', forkRepoName ? "The fork's repo name may differ from the base repo name" : `Fork name was guessed from base repo name '${repo}' (headRepository.name unavailable)`)}`);
      await log(`${formatAligned('', 'Hint:', 'Try running with --fork flag to create your own fork instead')}`);
      await safeExit(1, repositoryFailure('fork access', forkCheckResult));
    }
  }

  return { repoToClone, forkedRepo, upstreamRemote, prForkOwner: forkOwner };
};
// Issue #2198: clone-failure classification and partial-clone cleanup live in
// their own module to keep this file under the line-limit warning threshold.
// Re-exported so importers keep working.
import { createNetworkRetryWindow } from '../../network/retry-window.mjs';
import { checkSetupTransfer, checkSetupFetch, repositoryFailure, setupDiagnostic, RepositorySetupError } from '../../runtime/errors/repository-setup-failure.mjs';
import { assertEmptyCloneTarget, preservePartialClone } from '../../git/fresh-clone.mjs';
const wait = interruptibleDelay;
import { commandOutput, describeTransientError } from '../../runtime/errors/transient-errors.mjs';
import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { classifyCloneError, cleanPartialClone } from '../../cli/solve/clone-errors.mjs';
import { quietProbe } from '../../runtime/quiet-probe.mjs'; // issue #4221: keep read-only probe answers out of the attached log

export { classifyCloneError, cleanPartialClone };
// Clone repository and set up remotes with retry mechanism
export const cloneRepository = async (repoToClone, tempDir, argv, owner, repo, options = {}) => {
  const { log = lib.log, exit = safeExit, sleep = wait } = options;
  let partial = false;
  const preserve = async () => {
    if (await preservePartialClone(tempDir, log)) partial = true;
  };
  // Only this loop may retry a broken transfer. A rate limit may also
  // interrupt a checkout, so its independent wait uses the same safeguard.
  const progress = checkoutProgress({ repository: /^[\w.-]+(?:\/[\w.-]+)+$/u.test(repoToClone) ? repoToClone : owner + '/' + repo, emit: options.progress || emitSolveProgress });
  const run = async (strings, ...values) => {
    let tail = '';
    const command = $.raw({ mirror: false, captureLimit: 1024 * 1024, ...(options.signal && { signal: options.signal }) })(strings, ...values);
    const observe = chunk => {
      tail = (tail + String(chunk)).slice(-8192);
      progress.data(chunk);
    };
    command.on?.('stdout', observe);
    command.on?.('stderr', observe);
    const result = await command;
    if (Object.values(result.captureStatus || {}).some(status => status !== 'complete')) return { ...result, stderr: (result.stderr?.toString() ?? '') + '\n' + tail };
    return result;
  };
  let transfer = 0;
  let betweenTransfers = false;
  const begin = async () => {
    try {
      options.signal?.throwIfAborted();
      await assertEmptyCloneTarget(tempDir);
      options.signal?.throwIfAborted();
    } catch (error) {
      if (transfer) progress.failed(options.signal?.aborted ? 'CANCELLED' : 'INVALID_DESTINATION');
      throw error;
    }
    betweenTransfers = false;
    progress.begin(++transfer);
  };
  const clone =
    options.clone ??
    ((strings, ...values) =>
      ghWithRateLimitRetry(() => routeClone(run, strings, values), {
        label: '$gh (gh repo clone)',
        log,
        transientMaxAttempts: 1,
        beforeRateLimitRetry: async () => {
          betweenTransfers = true;
          try {
            await preserve();
          } catch (error) {
            progress.failed('PRESERVATION_FAILED');
            throw error;
          }
        },
        signal: options.signal,
        onRateLimitWait: delay => progress.retry('RATE_LIMIT', delay),
        afterRateLimitWait: begin,
      }));
  const window = createNetworkRetryWindow(options);
  const details = [];
  await log(`\n${formatAligned('📥', 'Cloning repository:', sanitizeCredentialText(repoToClone))}`);
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) await log(formatAligned('⏳', 'Clone attempt:', String(attempt)));
    await begin();
    let cloneResult;
    try {
      // network-retry-ok: cloneRepository validates and preserves partial work. github-retry-ok: cloneRepository owns retries.
      cloneResult = await clone`gh repo clone ${repoToClone} ${tempDir} -- --progress 2>&1`;
    } catch (error) {
      // Some runners reject instead of resolving a non-zero command result.
      const failure = describeTransientError(error, { truncatedReplyIsTransient: true });
      if (error?.name === 'AbortError' || options.signal?.aborted) {
        progress.failed('CANCELLED');
        if (!betweenTransfers) await preserve();
        throw error;
      }
      if (betweenTransfers) throw error;
      cloneResult = { code: 1, stderr: failure.text };
    }
    if (options.signal?.aborted) {
      progress.failed('CANCELLED');
      await preserve();
      options.signal.throwIfAborted();
    }
    // Issue #1957: `gh repo clone` (and the `git clone` it wraps) can exit 0 even when
    // the underlying transfer was interrupted — e.g. "fetch-pack: unexpected disconnect
    // while reading sideband packet" — leaving an incomplete or completely missing
    // working tree (no `.git`). Trusting the exit code alone made the solver report
    // "✅ Cloned to:" and then crash much later with the unhelpful "Failed to get
    // current branch". Verify the clone actually produced a usable git repository.
    let repoIsValid = false;
    if (cloneResult.code === 0 && !/fatal:|checkout failed|unexpected disconnect/i.test(commandOutput(cloneResult))) {
      // --is-inside-work-tree alone also accepts a parent checkout. A
      // genuine empty remote is handled by the auto-initialization path.
      const probe = $({ cwd: tempDir, ...QUIET_PROBE });
      const root = await probe`git rev-parse --show-toplevel`;
      if (root.code === 0 && root.stdout.toString().trim() === (await fs.realpath(tempDir))) {
        const head = await probe`git rev-parse --verify HEAD^{commit}`;
        repoIsValid = head.code === 0 || /cloned an empty repository/i.test(commandOutput(cloneResult));
      }
      if (!repoIsValid && argv.verbose) await log(formatAligned('🔧', 'Clone validation:', 'Missing worktree root or HEAD after exit 0'));
    }

    // Verify clone was successful (exit code 0 AND a valid working tree exists)
    if (cloneResult.code === 0 && repoIsValid) {
      progress.verified();
      await log(`${formatAligned('✅', 'Cloned to:', tempDir)}`);
      // Issue #2119: AI tools drop scratch state (`.formal-ai/`, `.playwright-mcp/`)
      // into the workspace. Exclude it here, once, so every later `git status` and
      // `git add -A` agrees instead of reading it as the AI's uncommitted work.
      await ensureAiToolScratchIgnored(tempDir, log);

      // Verify and fix remote configuration
      const remoteCheckResult = await $({ cwd: tempDir })`git remote -v 2>&1`;
      if (!remoteCheckResult.stdout?.toString() || !remoteCheckResult.stdout.toString().includes('origin')) {
        await log('   Setting up git remote...', { verbose: true });
        // Add origin remote manually
        await $({ cwd: tempDir })`git remote add origin ${hostingRepositoryUrl(repoToClone)}.git 2>&1`;
      }
      return; // Success - exit function
    }
    // Clone failed - analyze error and determine if retry is appropriate
    // Issue #1957: when the wrapper exited 0 but left no valid repo, surface the
    // interrupted-transfer output (which carries the real "unexpected disconnect"
    // reason) so it is classified as a retryable network error rather than UNKNOWN.
    const errorOutput = [commandOutput(cloneResult), cloneResult.code === 0 ? 'Clone exited 0 but no valid git repository was created (interrupted transfer / incomplete clone)' : ''].filter(Boolean).join('\n') || 'Unknown error';
    // Retain bounded evidence even during a day-long outage.
    const diagnostic = setupDiagnostic(errorOutput);
    if (!details.includes(diagnostic)) {
      if (details.length >= 5) details.pop();
      details.push(diagnostic);
    }
    const errorClassification = classifyCloneError(errorOutput);
    const network = errorClassification.type === 'NETWORK';
    const delay = network ? window.next(attempt) : attempt < 3 && errorClassification.retryable ? 2000 * 2 ** (attempt - 1) : null;
    try {
      await preserve();
    } catch (error) {
      progress.failed('PRESERVATION_FAILED');
      return exit(1, repositoryFailure('clone - could not move partial checkout, inspect the working directory', diagnostic + '\n' + sanitizeCredentialText(error.message), false));
    }
    if (argv.verbose) await log(`[clone] attempt=${attempt} type=${errorClassification.type} remainingMs=${window.remaining()} partial=${partial} ${diagnostic}`, { verbose: true });
    if (delay !== null) {
      await log(formatAligned('⚠️', 'Clone failed:', errorClassification.description));
      if (errorClassification.type === 'ANONYMOUS_RATE_LIMIT') {
        await ensureAuthenticatedGitTransport({ $, log, repair: true, reason: 'GitHub rejected the clone as unauthenticated' });
      }
      await log(formatAligned('⏳', 'Retrying:', `Waiting ${delay / 1000}s before attempt ${attempt + 1} (network budget ${Math.ceil(window.remaining() / 1000)}s remaining)`));
      progress.retry(errorClassification.type, delay);
      try {
        await sleep(delay, { signal: options.signal });
      } catch (error) {
        progress.failed('CANCELLED');
        throw error;
      }
      if (!network || !window.expired()) continue;
    }
    progress.failed(errorClassification.type);
    // Non-retryable error or max retries reached - fail with detailed error
    await log('');
    await log(`${formatAligned('❌', 'CLONE FAILED', '')}`, { level: 'error' });
    await log('');
    await log('  🔍 What happened:');
    await log(`     Failed to clone repository ${sanitizeCredentialText(repoToClone)}`);
    if (!errorClassification.retryable) {
      await log(`     Error type: ${errorClassification.description} (not retryable)`);
    } else {
      await log(`     Error type: ${errorClassification.description} (max retries exceeded)`);
    }
    await log('');
    await log('  📦 Error details:');
    for (const line of details.join('\n').split('\n')) {
      if (line.trim()) await log(`     ${line}`);
    }
    await log('');
    // Issue #1211: ENOSPC-specific guidance
    if (errorClassification.type === 'ENOSPC') {
      await log('  💡 Cause: Disk is full — not enough space to clone the repository');
      await log('');
      await log('  🔧 How to fix:');
      await log('     1. Check for saved work before freeing disk space');
      await log('     2. Check disk usage: df -h');
      await log('     3. Review unused Docker images and caches');
      await log('');
    } else if (errorClassification.type === 'NETWORK') {
      await log('  💡 The connection failed before the clone completed.');
      await log('  🔧 How to fix:');
      await log('     1. Check your network connection / VPN / proxy, then re-run the command');
      await log('     2. Check for an outage at https://www.githubstatus.com');
      await log('     3. On slow links, ask an administrator about a shallower clone.');
      await log('');
    } else {
      await log('  💡 Common causes:');
      await log("     • Repository doesn't exist or is private");
      await log('     • No GitHub authentication');
      await log('     • Network connectivity issues');
      if (errorClassification.type === 'TRANSIENT') await log('     • GitHub server issues (temporary)');
      if (errorClassification.type === 'RATE_LIMIT') await log('     • API rate limiting exceeded');
      // Issue #2192: the request never carried an Authorization header, so
      // GitHub counted it against the anonymous budget regardless of `gh auth status`.
      if (errorClassification.type === 'ANONYMOUS_RATE_LIMIT') await log('     • The clone was sent anonymously — GitHub throttles unauthenticated downloads');
      if (argv.fork) await log('     • Fork not ready yet (try again in a moment)');
      await log('');
      await log('  🔧 How to fix:');
      await log('     1. Check authentication: gh auth status');
      await log('     2. Login if needed: gh auth login');
      await log(`     3. Verify access: gh repo view ${owner}/${repo}`);
      if (argv.fork) await log(`     4. Check fork: gh repo view ${sanitizeCredentialText(repoToClone)}`);
      if (errorClassification.type === 'TRANSIENT') await log('     5. Wait and retry / check: https://www.githubstatus.com');
      if (errorClassification.type === 'RATE_LIMIT') await log('     5. Wait for rate limit to reset or use --token with different token');
      if (errorClassification.type === 'ANONYMOUS_RATE_LIMIT') {
        await log('     5. Make sure a token is available to git: gh auth token (or set GH_TOKEN)');
        await log('     6. Repair the git/gh state non-interactively: gh-setup-git-identity --repair');
        await log(`     7. Hive Mind normally authenticates git itself; if that was turned off, unset ${GIT_AUTH_TRANSPORT_DISABLE}`);
      }
      await log('');
    }
    const reason = repositoryFailure(`clone after ${attempt} attempt(s) (${errorClassification.description})`, details.join('\n'), network);
    return exit(1, reason + (partial ? '\nPartial checkout kept separately. See the task log for its path.' : '\nNo usable checkout was created.'));
  }
};

// Set up upstream remote and sync fork.
// Extracted into lib/github/repositories/fork-sync.mjs (#1893) to keep this file under the
// 1500-line limit; re-exported here so existing importers keep working.
export { setupUpstreamAndSync } from './fork-sync.mjs';
// Set up pr-fork remote for continuing someone else's fork PR with --fork flag
export const setupPrForkRemote = async (tempDir, argv, prForkOwner, repo, isContinueMode, owner = null) => {
  // Only set up pr-fork remote if:
  // 1. --fork flag is used (user wants to use their own fork)
  // 2. prForkOwner is provided (continuing an existing PR from a fork)
  // 3. In continue mode (auto-continue or continuing existing PR)
  if (!argv.fork || !prForkOwner || !isContinueMode) {
    return null;
  }

  // Get current user to check if it's someone else's fork
  await log(`\n${formatAligned('🔍', 'Checking PR fork:', 'Determining if branch is in another fork...')}`);
  const userResult = await $(QUIET_PROBE)`gh api user --jq .login`;
  checkSetupTransfer(userResult, 'PR fork user lookup');
  if (userResult.code !== 0) {
    await log(`${formatAligned('⚠️', 'Warning:', 'Failed to get current user, cannot set up pr-fork remote')}`);
    return null;
  }
  const currentUser = forkDestination(userResult.stdout.toString().trim());

  // If PR is from current user's fork, no need for pr-fork remote
  if (prForkOwner === currentUser) {
    await log(`${formatAligned('ℹ️', 'PR fork owner:', 'Same as current user, using origin remote')}`);
    return null;
  }
  // This is someone else's fork - add it as pr-fork remote
  // IMPORTANT: The fork owner's repository name is independent of our naming preferences
  // We need to discover the actual fork name, not assume it matches our convention
  // This fixes issue #1217 where incorrect fork name was used

  await log(`${formatAligned('🔗', 'Setting up pr-fork:', "Branch exists in another user's fork")}`);
  await log(`${formatAligned('', 'PR fork owner:', prForkOwner)}`);
  await log(`${formatAligned('', 'Current user:', currentUser)}`);
  // Discover the actual fork repository name by querying GitHub API
  // The fork could have any name (standard, prefixed, or custom renamed)
  let prForkRepoName = null;

  // Strategy 1: Query the upstream repo's forks to find this user's fork
  if (owner) {
    await log(`${formatAligned('🔍', 'Discovering fork name:', `Searching ${owner}/${repo}/forks for ${prForkOwner}'s fork...`)}`);
    // Issue #2119: the double quotes here are jq syntax, so the expression is
    // built in JS and interpolated as one already-escaped argument.
    const forkNameFilter = `.[] | select(.owner.login == ${JSON.stringify(prForkOwner)}) | .name`;
    // Issue #2135: `mirror: false` - a popular repository has thousands of
    // forks, and only the matching name is used.
    const forksResult = await $(QUIET_PROBE)`gh api repos/${owner}/${repo}/forks --paginate --jq ${forkNameFilter}`;
    checkSetupTransfer(forksResult, 'PR fork lookup');
    if (forksResult.code === 0 && forksResult.stdout?.toString()) {
      const forkName = forksResult.stdout.toString().trim().split('\n')[0]; // Take first match
      if (forkName) {
        prForkRepoName = forkName;
        await log(`${formatAligned('✅', 'Found fork:', `${prForkOwner}/${prForkRepoName}`)}`);
      }
    }
  }
  // Strategy 2: If not found in forks list, try common naming patterns
  if (!prForkRepoName) {
    const possibleNames = [
      repo, // Standard name: "eo2js"
      owner ? forkRepositoryName(owner, repo, true) : null, // Prefixed name: "objectionary-eo2js"
    ].filter(Boolean);

    await log(`${formatAligned('🔍', 'Trying common names:', possibleNames.join(', '))}`);
    for (const candidateName of possibleNames) {
      const checkResult = await quietProbe($)`gh repo view ${prForkOwner}/${candidateName} --json name`;
      checkSetupTransfer(checkResult, 'PR fork access');
      if (checkResult.code === 0) {
        prForkRepoName = candidateName;
        await log(`${formatAligned('✅', 'Found fork:', `${prForkOwner}/${prForkRepoName}`)}`);
        break;
      }
    }
  }

  // If still not found, we cannot proceed
  if (!prForkRepoName) {
    await log(`${formatAligned('❌', 'Error:', `Could not find ${prForkOwner}'s fork of ${owner}/${repo}`)}`);
    await log(`${formatAligned('', 'Checked:', `${prForkOwner}/${repo} and ${prForkOwner}/${forkRepositoryName(owner, repo, true)}`)}`);
    await log(`${formatAligned('', 'Suggestion:', 'The fork may have been deleted or renamed')}`);
    await log(`${formatAligned('', 'Workaround:', 'Remove --fork flag to continue work in the original fork')}`);
    return null;
  }
  await log(`${formatAligned('', 'Action:', `Adding ${prForkOwner}/${prForkRepoName} as pr-fork remote`)}`);

  const addRemoteResult = await $({
    cwd: tempDir,
  })`git remote add pr-fork ${hostingRepositoryUrl(prForkOwner, prForkRepoName)}.git`;
  if (addRemoteResult.code !== 0) {
    await log(`${formatAligned('❌', 'Error:', 'Failed to add pr-fork remote')}`);
    if (addRemoteResult.stderr?.toString()) {
      await log(`${formatAligned('', 'Details:', addRemoteResult.stderr.toString().trim())}`);
    }
    await log(`${formatAligned('', 'Suggestion:', 'The PR branch may not be accessible')}`);
    await log(`${formatAligned('', 'Workaround:', 'Remove --fork flag to continue work in the original fork')}`);
    return null;
  }
  await log(`${formatAligned('✅', 'Remote added:', 'pr-fork')}`);
  // Fetch from pr-fork to get the branch
  await log(`${formatAligned('📥', 'Fetching branches:', 'From pr-fork remote...')}`);
  const fetchPrForkResult = await $({ cwd: tempDir })`git fetch pr-fork`;
  checkSetupFetch(fetchPrForkResult, 'pr-fork');
  if (fetchPrForkResult.code !== 0) {
    await log(`${formatAligned('❌', 'Error:', 'Failed to fetch from pr-fork')}`);
    if (commandOutput(fetchPrForkResult)) {
      await log(`${formatAligned('', 'Details:', commandOutput(fetchPrForkResult))}`);
    }
    await log(`${formatAligned('', 'Suggestion:', 'Check if you have access to the fork')}`);
    return null;
  }

  await log(`${formatAligned('✅', 'Fetched:', 'pr-fork branches')}`);
  await log(`${formatAligned('ℹ️', 'Next step:', 'Will checkout branch from pr-fork remote')}`);
  return 'pr-fork';
};
// Checkout branch for continue mode (PR branch from remote)
// prNumber is optional - when provided, enables PR refs fallback (refs/pull/{number}/head)
export const checkoutPrBranch = async (tempDir, branchName, prForkRemote, prForkOwner, prNumber = null) => {
  await log(`\n${formatAligned('🔄', 'Checking out PR branch:', branchName)}`);

  // Determine which remote to use for branch checkout
  const remoteName = prForkRemote || 'origin';
  // First fetch all branches from remote (if not already fetched from pr-fork)
  if (!prForkRemote) {
    await log(`${formatAligned('📥', 'Fetching branches:', 'From remote...')}`);
    emitSolveProgress({ phase: 'fetching' });
    const fetchResult = await $({ cwd: tempDir })`git fetch origin`;
    emitSolveProgress({ phase: 'checkout' });
    checkSetupFetch(fetchResult, 'origin');

    if (fetchResult.code !== 0) {
      await log('Warning: Failed to fetch branches from remote', { level: 'warning' });
    }
  } else {
    await log(`${formatAligned('ℹ️', 'Using pr-fork remote:', `Branch exists in ${prForkOwner}'s fork`)}`);
  }
  // Checkout the PR branch (it might exist locally or remotely)
  const localBranchResult = await $({ cwd: tempDir })`git show-ref --verify --quiet refs/heads/${branchName}`;

  let checkoutResult;
  if (localBranchResult.code === 0) {
    // Branch exists locally
    checkoutResult = await $({ cwd: tempDir })`git checkout ${branchName}`;
  } else {
    // Branch doesn't exist locally, try to checkout from remote
    checkoutResult = await $({ cwd: tempDir })`git checkout -b ${branchName} ${remoteName}/${branchName}`;
    // If checkout from origin failed, try upstream remote as fallback
    // This handles the case where we're in fork mode but the PR branch exists in upstream
    // (e.g., a bot created PR in the upstream repo, not a fork PR)
    if (checkoutResult.code !== 0 && remoteName === 'origin') {
      await log(`${formatAligned('🔄', 'Branch not in origin:', 'Checking upstream remote...')}`);

      // Check if upstream remote exists
      const upstreamCheckResult = await $({ cwd: tempDir })`git remote get-url upstream 2>/dev/null`;
      if (upstreamCheckResult.code === 0) {
        // Fetch from upstream to ensure we have the latest branches
        await log(`${formatAligned('📥', 'Fetching from upstream:', 'Looking for PR branch...')}`);
        const fetchUpstreamResult = await $({ cwd: tempDir })`git fetch upstream`;
        checkSetupFetch(fetchUpstreamResult, 'upstream');
        if (fetchUpstreamResult.code === 0) {
          // Check if branch exists in upstream
          const upstreamBranchCheckResult = await $({ cwd: tempDir })`git show-ref --verify --quiet refs/remotes/upstream/${branchName}`;

          if (upstreamBranchCheckResult.code === 0) {
            await log(`${formatAligned('✅', 'Found branch in upstream:', `upstream/${branchName}`)}`);
            // Try to checkout from upstream instead
            checkoutResult = await $({ cwd: tempDir })`git checkout -b ${branchName} upstream/${branchName}`;
            if (checkoutResult.code === 0) {
              await log(`${formatAligned('ℹ️', 'Note:', 'PR branch was in upstream repository, not your fork')}`);
              await log(`${formatAligned('', '', 'This can happen when a bot creates a PR directly in the main repository')}`);
            }
          } else {
            await log(`${formatAligned('⚠️', 'Branch not found:', `Not in origin or upstream remotes`)}`, { level: 'warning' });
          }
        } else {
          await log(`${formatAligned('⚠️', 'Warning:', 'Failed to fetch from upstream')}`, { level: 'warning' });
        }
      }
    }

    // FALLBACK: If all remote checks failed and we have a PR number,
    // use GitHub's special PR refs (refs/pull/{number}/head)
    // This works regardless of fork naming conventions and doesn't require fork access
    // See: https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/checking-out-pull-requests-locally
    if (checkoutResult.code !== 0 && prNumber) {
      const ref = { github: `pull/${prNumber}/head`, gitlab: `merge-requests/${prNumber}/head`, bitbucket: `pull-requests/${prNumber}/from` }[currentHost().name];
      await log(`${formatAligned('🔄', 'Trying PR refs fallback:', `Fetching refs/${ref}...`)}`);
      // Fetch the PR head using GitHub's special refs
      const prRefFetchResult = await $({ cwd: tempDir })`git fetch origin ${ref}:${branchName}`;
      checkSetupFetch(prRefFetchResult, 'origin PR ref');

      if (prRefFetchResult.code === 0) {
        await log(`${formatAligned('✅', 'Fetched PR ref:', `refs/${ref}`)}`);
        checkoutResult = await $({ cwd: tempDir })`git checkout ${branchName}`;
        if (checkoutResult.code === 0) {
          await log(`${formatAligned('ℹ️', 'Note:', 'Checked out using GitHub PR refs (fork access not required)')}`);
          await log(`${formatAligned('', '', 'This is a read-only checkout - you may need to push to a different branch')}`);
        }
      } else {
        await log(`${formatAligned('⚠️', 'PR refs fallback failed:', 'Could not fetch PR head')}`);
        if (commandOutput(prRefFetchResult)) {
          await log(`${formatAligned('', 'Details:', commandOutput(prRefFetchResult))}`);
        }
      }
    }
  }

  return checkoutResult;
};
// Issue #2187: the success-path cleanup helpers moved to their own module when
// docker-image reclamation pushed this file back over the 1350-line warning
// threshold. Re-exported so existing importers keep working unchanged.
export { cleanupAgentSnapshotStores, cleanupSupersededDockerImages, cleanupTempDirectory } from '../../cli/solve/cleanup.mjs';
