import { emitSolveProgress } from '../../cli/solve/progress.mjs';
import { currentHost } from '../../git-hosting/context.mjs';
/**
 * Repository setup functionality for solve.mjs
 * Handles repository cloning, forking, and remote setup
 */

// Issue #1625: centralized markers + tracked posting for the "empty repo"
// issue comment so it's excluded from --auto-attach-solution-summary's check.
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { checkSetupFetch, repositoryFailure, RepositorySetupError } from '../../runtime/errors/repository-setup-failure.mjs';
import { commandOutput } from '../../runtime/errors/transient-errors.mjs';
import { REPOSITORY_INITIALIZATION_REQUIRED_MARKER, findCommentWithMarker, postTrackedComment } from '../comments/tool-comments.mjs';
import { QUIET_PROBE } from '../../runtime/quiet-probe.mjs'; // issue #2130: keep read-only probe payloads out of the attached log
// Issue #2192: a credential helper is never consulted for a *public* clone
// (github.com answers 200, so git never asks), which is why an authenticated
// container still got throttled as anonymous. The token has to be sent
// preemptively, before the first git network call.
import { hasGitAuthConfig, ensureAuthenticatedGitTransport } from './git-auth-transport.mjs';
import { filterAiToolScratchFromStatus } from '../../agents/ai-tool-scratch.mjs';
import { handleUncommittedChangesAfterClone } from '../../git/clone-status.mjs'; // issue #4063
import { isPrepareOnly } from '../../formal-ai/index.mjs';

export async function setupRepositoryAndClone({ argv, owner, repo, forkOwner, forkRepoName, tempDir, isContinueMode, issueUrl, log, $, needsClone = true }) {
  const prepareOnly = isPrepareOnly(argv);
  // Issue #2192: authenticate git *before* the first clone/fetch. Doing this
  // afterwards (as setupGitCredentialHelper does) is too late — the clone is the
  // call GitHub rejected with "temporarily limiting some unauthenticated downloads".
  await ensureAuthenticatedGitTransport({ $, log, reason: 'repository setup' });

  // Check for a usable checkout before recovery can touch the index.
  // Keep the lock check and local checkpoint ahead of any branch changes.
  if (!needsClone) {
    emitSolveProgress({ phase: 'reusing', repository: owner + '/' + repo });
    const hasHead = await verifyExistingCheckout(tempDir, $);
    if (hasHead && !prepareOnly && (argv.resume || process.env.HIVE_MIND_KILL_RECOVERY)) await (await import('../../../recovery/workspace.mjs')).prepareRecoveryWorkspace(tempDir, log);
  }

  // Set up repository and handle forking
  const { repoToClone, forkedRepo, upstreamRemote, prForkOwner } = await setupRepository(argv, owner, repo, forkOwner, issueUrl, forkRepoName);

  // Clone repository and set up remotes (skip if needsClone is false - directory already has repo)
  if (needsClone) {
    await cloneRepository(repoToClone, tempDir, argv, owner, repo);
    // Set up upstream remote and sync fork if needed
    await setupUpstreamAndSync(tempDir, forkedRepo, upstreamRemote, owner, repo, argv);
  } else {
    await log('ℹ️  Skipping clone: Using existing repository in working directory');
    // Still need to ensure upstream remote is set up if using fork mode
    if (forkedRepo && upstreamRemote) {
      await setupUpstreamAndSync(tempDir, forkedRepo, upstreamRemote, owner, repo, argv);
    }
  }

  // Set up pr-fork remote if we're continuing someone else's fork PR with --fork flag
  const prForkRemote = prepareOnly ? null : await setupPrForkRemote(tempDir, argv, prForkOwner, repo, isContinueMode, owner);

  // Set up git authentication using gh
  await setupGitCredentialHelper({ tempDir, log, $ });

  return { repoToClone, forkedRepo, upstreamRemote, prForkRemote, prForkOwner };
}

/**
 * Point git at `gh` for GitHub credentials.
 *
 * Issue #2130: `gh auth setup-git` only ever writes the *global* gitconfig. In
 * a container where `~/.gitconfig` is bind-mounted, git cannot replace it and
 * gh reports `failed to set up git credential helper: failed to run git: error:
 * could not write config file /home/box/.gitconfig: Device or resource busy`.
 * Hive Mind used to mirror that line raw and continue with no credential helper
 * at all, so the real failure only surfaced later as a push error.
 *
 * The clone-local config is equivalent for our purposes and is never
 * bind-mounted, so it is used as the fallback. The empty `helper` entry first
 * clears any inherited helper, exactly as `gh auth setup-git` does.
 */
export async function setupGitCredentialHelper({ tempDir, log, $, hosts = ['github.com'] }) {
  if (currentHost().name !== 'github') return { scope: 'environment', hosts: [currentHost().hostname] };
  const authSetupResult = await $({ cwd: tempDir, ...QUIET_PROBE })`gh auth setup-git 2>&1`;
  if (authSetupResult.code === 0) return { scope: 'global', hosts };

  if (hasGitAuthConfig(process.env, hosts)) return { scope: 'environment', hosts };
  const reason = commandOutput(authSetupResult);
  await log(`ℹ️  gh auth setup-git could not write the global gitconfig${reason ? `: ${reason.split('\n')[0]}` : ''}`, { verbose: true });

  const failures = [];
  for (const host of hosts) {
    const key = `credential.https://${host}.helper`;
    const cleared = await $({ cwd: tempDir, ...QUIET_PROBE })`git config --local --replace-all ${key} ""`;
    const configured = await $({ cwd: tempDir, ...QUIET_PROBE })`git config --local --add ${key} ${'!gh auth git-credential'}`;
    if (cleared.code !== 0 || configured.code !== 0) failures.push(host);
  }

  if (failures.length) {
    await log(`⚠️  Could not configure a git credential helper for ${failures.join(', ')} - pushes may require credentials in the remote URL`, { level: 'warning' });
    return { scope: 'none', hosts: failures };
  }

  await log('🔑 Configured the gh credential helper for this clone (the global gitconfig is not writable)', { verbose: true });
  return { scope: 'local', hosts };
}

async function setupRepository(argv, owner, repo, forkOwner, issueUrl, forkRepoName) {
  const repository = await import('./repository.mjs');
  const { setupRepository: setupRepoFn } = repository;
  return await setupRepoFn(argv, owner, repo, forkOwner, issueUrl, forkRepoName);
}

async function cloneRepository(repoToClone, tempDir, argv, owner, repo) {
  const repository = await import('./repository.mjs');
  const { cloneRepository: cloneRepoFn } = repository;
  return await cloneRepoFn(repoToClone, tempDir, argv, owner, repo);
}

async function setupUpstreamAndSync(tempDir, forkedRepo, upstreamRemote, owner, repo, argv) {
  const repository = await import('./repository.mjs');
  const { setupUpstreamAndSync: setupUpstreamFn } = repository;
  return await setupUpstreamFn(tempDir, forkedRepo, upstreamRemote, owner, repo, argv);
}

async function setupPrForkRemote(tempDir, argv, prForkOwner, repo, isContinueMode, owner) {
  const repository = await import('./repository.mjs');
  const { setupPrForkRemote: setupPrForkFn } = repository;
  return await setupPrForkFn(tempDir, argv, prForkOwner, repo, isContinueMode, owner);
}

/**
 * @param {object} options
 * @param {(result: {mode: string, promptLines: string[], neutralized: string[], changes: string[], remaining: string[], statusOutput: string}) => void} [options.onCloneStatus]
 *   Issue #4063: called when the clone was not clean and the run continues;
 *   `promptLines` go into the AI's user prompt, `statusOutput` is what
 *   `git status --porcelain` reports afterwards.
 * @returns {Promise<string>} the default branch
 */
export async function verifyDefaultBranchAndStatus({ needsClone = true, tempDir, log, formatAligned, $, argv, owner, repo, issueUrl, onCloneStatus }) {
  // Verify we're on the default branch and get its name
  const defaultBranchResult = await $({ cwd: tempDir })`git branch --show-current`;

  if (defaultBranchResult.code !== 0) {
    // Issue #1957: the most common cause of this failure is an interrupted/incomplete
    // clone — `git` reports "fatal: not a git repository" because there is no `.git`
    // directory. The previous message ("Failed to get current branch") gave the user
    // no idea what happened or what to do. Detect the incomplete-clone case and give
    // concrete, actionable instructions instead.
    const branchErr = ((defaultBranchResult.stderr?.toString() || '') + (defaultBranchResult.stdout?.toString() || '')).trim();
    const isNotAGitRepo = /not a git repository/i.test(branchErr);

    await log('');
    await log(`${formatAligned('❌', isNotAGitRepo ? 'INCOMPLETE CLONE DETECTED' : 'FAILED TO READ CURRENT BRANCH', '')}`, { level: 'error' });
    await log('');
    await log('  🔍 What happened:');
    if (isNotAGitRepo) {
      await log(`     The working directory is not a valid git repository: ${tempDir}`);
      await log('     This almost always means the clone was interrupted before it finished');
      await log('     (e.g. "fetch-pack: unexpected disconnect while reading sideband packet"),');
      await log('     so no .git directory was created.');
    } else {
      await log(`     Could not determine the current branch in: ${tempDir}`);
    }
    await log('');
    await log('  📦 Error details:');
    for (const line of (branchErr || 'Unknown error').split('\n')) {
      if (line.trim()) await log(`     ${line}`);
    }
    await log('');
    await log('  🔧 How to fix:');
    await log('     1. Check your network connection / VPN / proxy (interrupted transfers are usually transient)');
    await log('     2. Re-run the command — the solver retries clones automatically and a fresh run usually succeeds');
    if (owner && repo) await log(`     3. Verify access to the repository: gh repo view ${owner}/${repo}`);
    await log(`     ${owner && repo ? '4' : '3'}. Check GitHub status if it keeps failing: https://www.githubstatus.com`);
    await log('');
    await log('  ℹ️  If this is reproducible, ask a Hive Mind administrator to inspect the solver terminal log for the clone error.');
    await log('');

    await log('Error: Failed to get current branch');
    if (branchErr) await log(branchErr);
    throw new Error(isNotAGitRepo ? 'Failed to get current branch - working directory is not a git repository (incomplete clone)' : 'Failed to get current branch');
  }

  let defaultBranch = defaultBranchResult.stdout.toString().trim();
  const isEmptyRepo = await detectEmptyRepository(tempDir, $);

  if (isEmptyRepo) {
    if (isPrepareOnly(argv)) throw new Error('Command preparation needs a repository with at least one commit.');
    if (argv && argv.autoInitRepository && owner && repo) {
      await log('');
      await log(`${formatAligned('⚠️', 'EMPTY REPOSITORY', 'detected')}`, { level: 'warn' });
      await log(`${formatAligned('', '', `Repository ${owner}/${repo} contains no commits`)}`);
      await log(`${formatAligned('', '', '--auto-init-repository is enabled, attempting initialization...')}`);
      await log('');

      const repository = await import('./repository.mjs');
      const { tryInitializeEmptyRepository } = repository;
      const initialized = await tryInitializeEmptyRepository(owner, repo);

      if (initialized) {
        await log('');
        await log(`${formatAligned('🔄', 'Re-fetching:', 'Pulling initialized repository...')}`);
        // Wait for GitHub to process the new file
        await interruptibleDelay(2000);

        // Re-fetch the origin to get the new commit
        const fetchResult = await $({ cwd: tempDir })`git fetch origin`;
        checkSetupFetch(fetchResult, 'origin');
        if (fetchResult.code !== 0) {
          await log(`${formatAligned('❌', 'Fetch failed:', 'Could not fetch after initialization')}`, { level: 'error' });
          throw new RepositorySetupError(repositoryFailure('fetch after empty repository initialization', fetchResult));
        }

        // Determine default branch name from the remote
        const remoteHeadResult = await $({ cwd: tempDir })`git remote show origin`;
        let remoteBranch = 'main'; // default fallback
        if (remoteHeadResult.code === 0) {
          const remoteOutput = remoteHeadResult.stdout.toString();
          const headMatch = remoteOutput.match(/HEAD branch:\s*(\S+)/);
          if (headMatch) {
            remoteBranch = headMatch[1];
          }
        }

        // Checkout the remote branch locally
        const checkoutResult = await $({ cwd: tempDir })`git checkout -b ${remoteBranch} origin/${remoteBranch}`;
        if (checkoutResult.code !== 0) {
          // Try alternative: maybe the branch already exists locally somehow
          const altResult = await $({ cwd: tempDir })`git checkout ${remoteBranch}`;
          if (altResult.code !== 0) {
            await log(`${formatAligned('❌', 'Checkout failed:', `Could not checkout ${remoteBranch} after initialization`)}`, { level: 'error' });
            throw new Error('Failed to checkout branch after empty repository initialization');
          }
        }

        defaultBranch = remoteBranch;
        await log(`${formatAligned('✅', 'Repository initialized:', `Now on branch ${defaultBranch}`)}`);
        await log(`\n${formatAligned('📌', 'Default branch:', defaultBranch)}`);
      } else {
        await log('');
        await log(`${formatAligned('❌', 'AUTO-INIT FAILED', '')}`, { level: 'error' });
        await log('');
        await log('  🔍 What happened:');
        await log(`     Repository ${owner}/${repo} is empty (no commits).`);
        await log('     --auto-init-repository was enabled but initialization failed.');
        await log('     You may not have write access to create files in the repository.');
        await log('');
        await log('  💡 How to fix:');
        await log('     Option 1: Ask repository owner to add initial content');
        await log('              Even a simple README.md file would allow branch creation');
        await log('');
        await log(`     Option 2: Manually initialize: gh api repos/${owner}/${repo}/contents/README.md \\`);
        await log('                --method PUT --field message="Initialize repository" \\');
        await log('                --field content="$(echo "# repo" | base64)"');
        await log('');

        // Post a comment on the issue informing about the empty repository
        await tryCommentOnIssueAboutEmptyRepo({ issueUrl, owner, repo, log, formatAligned, $ });

        throw new Error('Empty repository auto-initialization failed');
      }
    } else {
      await log('');
      await log(`${formatAligned('❌', 'EMPTY REPOSITORY DETECTED', '')}`, { level: 'error' });
      await log('');
      await log('  🔍 What happened:');
      await log(`     The repository${owner && repo ? ` ${owner}/${repo}` : ''} is empty (no commits).`);
      await log('     Cannot create branches or pull requests on an empty repository.');
      await log('');
      await log('  💡 How to fix:');
      await log('     Option 1: Use --auto-init-repository flag to automatically create a README.md');
      await log(`              solve <issue-url> --auto-init-repository`);
      await log('');
      await log('     Option 2: Ask repository owner to add initial content');
      await log('              Even a simple README.md file would allow branch creation');
      await log('');

      // Post a comment on the issue informing about the empty repository
      await tryCommentOnIssueAboutEmptyRepo({ issueUrl, owner, repo, log, formatAligned, $ });

      throw new Error('Empty repository detected - use --auto-init-repository to initialize');
    }
  } else if (!defaultBranch) {
    await log('');
    await log(`${formatAligned('❌', 'DEFAULT BRANCH DETECTION FAILED', '')}`, { level: 'error' });
    await log('');
    await log('  🔍 What happened:');
    await log("     Unable to determine the repository's default branch.");
    await log('');
    await log('  💡 This might mean:');
    await log('     • Unusual repository configuration');
    await log('     • Git command issues');
    await log('');
    await log('  🔧 How to fix:');
    await log('     1. Check repository status');
    await log(`     2. Verify locally: cd ${tempDir} && git branch`);
    await log(`     3. Check remote: cd ${tempDir} && git branch -r`);
    await log('');
    throw new Error('Default branch detection failed');
  } else {
    await log(`\n${formatAligned('📌', 'Default branch:', defaultBranch)}`);
  }

  // Ensure we're on a clean default branch
  const statusResult = await $({ cwd: tempDir })`git status --porcelain`;
  if (statusResult.code !== 0) {
    await log('Error: Failed to check git status');
    await log(statusResult.stderr?.toString() ? statusResult.stderr.toString() : 'Unknown error');
    throw new Error('Failed to check git status');
  }

  // Note: Empty output means clean working directory
  const statusOutput = filterAiToolScratchFromStatus(statusResult.stdout.toString());
  if (statusOutput && !needsClone) {
    await log('Inherited changes in reused workspace. Preserving ' + statusOutput.split('\n').length + ' path(s).');
    return defaultBranch;
  }
  if (statusOutput) {
    // Issue #4063: a fresh clone can already be "dirty" - e.g. a CRLF blob
    // marked `text eol=crlf` is reported as modified by every clone although
    // its bytes equal the commit. By default the run continues and the AI is
    // told in its prompt; --uncommitted-changes-after-clone fail restores the
    // old hard stop (lib/git/clone-status.mjs).
    const result = await handleUncommittedChangesAfterClone({ cwd: tempDir, argv, log, statusOutput });
    const after = await $({ cwd: tempDir, signal: AbortSignal.timeout(60000) })`git status --porcelain`;
    onCloneStatus?.({ ...result, statusOutput: after.code === 0 ? filterAiToolScratchFromStatus(after.stdout.toString()) : '' });
  }

  return defaultBranch;
}

/**
 * Try to post a comment on the issue informing the user about the empty repository.
 * This is a non-critical operation - errors are silently ignored.
 * When --auto-init-repository succeeds, no comment is posted (no action needed from the user).
 */
async function tryCommentOnIssueAboutEmptyRepo({ issueUrl, owner, repo, log, formatAligned, $ }) {
  if (!issueUrl) return;

  try {
    const issueMatch = issueUrl.match(/\/issues\/(\d+)/);
    if (!issueMatch) return;

    const issueNumber = issueMatch[1];
    // Issue #3684: a repeated run does not ask a second time.
    const existingId = await findCommentWithMarker({ $, owner, repo, targetNumber: issueNumber, marker: REPOSITORY_INITIALIZATION_REQUIRED_MARKER });
    if (existingId) {
      await log(`${formatAligned('ℹ️', 'Comment exists:', `Issue #${issueNumber} already asks to initialize the repository (id=${existingId}); not posting again`)}`);
      return;
    }
    await log(`${formatAligned('💬', 'Creating comment:', 'Informing about empty repository...')}`);

    const commentBody = `## ⚠️ ${REPOSITORY_INITIALIZATION_REQUIRED_MARKER}

Hello! I attempted to work on this issue, but encountered a problem:

**Issue**: The repository is empty (no commits) and branches cannot be created.
**Reason**: Git cannot create branches in a repository with no commits.

### 🔧 How to resolve:

**Option 1: Use \`--auto-init-repository\` flag**
Re-run the solver with the \`--auto-init-repository\` flag to automatically create a simple README.md:
\`\`\`
solve ${issueUrl} --auto-init-repository
\`\`\`

**Option 2: Initialize the repository yourself**
Please add initial content to the repository. Even a simple README.md (even if it is empty or contains just the title) file would make it possible to create branches and work on this issue.

Once the repository contains at least one commit with any file, I'll be able to proceed with solving this issue.

Thank you!`;

    const posted = await postTrackedComment({ $, owner, repo, targetNumber: issueNumber, targetType: 'issue', body: commentBody });
    if (posted.ok) {
      await log(`${formatAligned('✅', 'Comment created:', `Posted to issue #${issueNumber}${posted.commentId ? ` (id=${posted.commentId})` : ''}`)}`);
    } else {
      await log(`${formatAligned('⚠️', 'Note:', 'Could not post comment to issue (this is not critical)')}`);
    }
  } catch {
    // Silently ignore comment creation errors - not critical to the process
    await log(`${formatAligned('⚠️', 'Note:', 'Could not post comment to issue (this is not critical)')}`);
  }
}

/**
 * Detect if a cloned repository is empty (has no commits).
 * An empty repository has no branches and no commits.
 */
async function detectEmptyRepository(tempDir, $) {
  // Check if there are any commits in the repository
  const logResult = await $({ cwd: tempDir })`git rev-parse --verify HEAD 2>&1`;
  if (logResult.code === 0) {
    return false;
  }

  // git rev-parse HEAD fails when there are no commits
  const output = commandOutput(logResult);
  if (output.includes('unknown revision') || output.includes('ambiguous argument') || output.includes('bad default revision') || output.includes('does not have any commits') || output.includes('Needed a single revision')) {
    return true;
  }

  // Fall back to remote branch absence for Git versions with different
  // no-commit messages, but only after HEAD lookup failed.
  const remoteBranchResult = await $({ cwd: tempDir })`git branch -r`;
  if (remoteBranchResult.code === 0) {
    const branches = remoteBranchResult.stdout.toString().trim();
    if (!branches) {
      return true;
    }
  }

  return false;
}

// A .git entry alone might be an interrupted clone. Permit an unborn
// branch only when the remote confirms it has no refs (ls-remote exit 2).
// Return whether there is an existing commit to checkpoint on resume.
export async function verifyExistingCheckout(tempDir, $) {
  const git = $({ cwd: tempDir, ...QUIET_PROBE });
  const prefix = await git`git rev-parse --show-prefix`;
  if (prefix.code === 0 && !prefix.stdout?.toString().trim()) {
    const head = await git`git rev-parse --verify HEAD^{commit}`;
    if (head.code === 0) return true;
    const remote = await git`git ls-remote --exit-code origin`;
    if (remote.code === 2) return false;
    if (remote.code !== 0) throw new RepositorySetupError(repositoryFailure('checking origin for an incomplete clone', remote));
  }
  throw new RepositorySetupError(repositoryFailure('clone validation', 'Incomplete clone in the working directory. Keep the existing files and use a fresh directory.', false));
}
