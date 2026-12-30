/**
 * Branch creation and checkout functionality for solve.mjs
 * Handles creating new branches or checking out existing PR branches
 */
import { completeGitOutput, gitObjectId, gitOutput } from '../../git/verified-output.mjs';
import { QUIET_PROBE } from '../../runtime/quiet-probe.mjs';
import { shellQuote } from '../../runtime/shell-command.mjs';
import { checkSetupFetch, checkSetupTransfer, setupDiagnostic } from '../../runtime/errors/repository-setup-failure.mjs';
import { commandOutput } from '../../runtime/errors/transient-errors.mjs';
import { isPrepareOnly } from '../../formal-ai/index.mjs';

import { parseIssueBranchName } from '../issue-branch.mjs';
import { guardIssueCreation } from '../pulls/open-for-issue.mjs';
export { matchesIssuePattern, parseIssueBranchName } from '../issue-branch.mjs';

export function isValidIssueBranchName(branch, issueNumber = null) {
  const parsed = parseIssueBranchName(branch);
  return Boolean(parsed && (issueNumber === null || parsed.issueNumber === String(issueNumber)));
}

export const getIssueBranchPrefix = issueNumber => `issue-${issueNumber}-`;

// Destructive cleanup still requires a generated hash.
export function detectBranchFormat(branch) {
  const suffix = parseIssueBranchName(branch)?.randomId;
  if (/^[a-f0-9]{12}$/.test(suffix)) return 'new';
  if (/^[a-f0-9]{8}$/.test(suffix)) return 'legacy';
  return null;
}

/**
 * Validates a branch name for use as --base-branch.
 * Rejects URLs, invalid git ref characters, and enforces safe naming conventions.
 * Based on git-check-ref-format rules: https://git-scm.com/docs/git-check-ref-format
 *
 * @param {string} branchName - The branch name to validate
 * @returns {{ valid: boolean, reason?: string }} Validation result
 */
export function validateBranchName(branchName) {
  if (!branchName || typeof branchName !== 'string') {
    return { valid: false, reason: 'Branch name must be a non-empty string' };
  }

  const trimmed = branchName.trim();
  if (trimmed !== branchName) {
    return { valid: false, reason: 'Branch name must not have leading or trailing whitespace' };
  }

  // Reject URLs (the primary use case from issue #1482)
  if (/^https?:\/\//i.test(branchName) || /^git@/i.test(branchName) || /^ssh:\/\//i.test(branchName)) {
    return { valid: false, reason: `Value looks like a URL, not a branch name. Use just the branch name (e.g. "main", "develop")` };
  }

  // Reject if it contains :// anywhere (catches other protocol-like URLs)
  if (branchName.includes('://')) {
    return { valid: false, reason: `Value contains "://" which is not valid in a branch name` };
  }

  // Git ref format rules:
  // Cannot contain ASCII control characters (bytes < 0x20) or DEL (0x7F)
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(branchName)) {
    return { valid: false, reason: 'Branch name must not contain control characters' };
  }

  // Cannot contain space, ~, ^, :, ?, *, [, or backslash
  if (/[ ~^:?*[\]\\]/.test(branchName)) {
    return { valid: false, reason: 'Branch name contains invalid characters (spaces, ~, ^, :, ?, *, [, ] or \\ are not allowed)' };
  }

  // Cannot contain ..
  if (branchName.includes('..')) {
    return { valid: false, reason: 'Branch name must not contain ".."' };
  }

  // Cannot start with . or -
  if (branchName.startsWith('.') || branchName.startsWith('-')) {
    return { valid: false, reason: 'Branch name must not start with "." or "-"' };
  }

  // Cannot end with . or .lock
  if (branchName.endsWith('.') || branchName.endsWith('.lock')) {
    return { valid: false, reason: 'Branch name must not end with "." or ".lock"' };
  }

  // Cannot contain @{
  if (branchName.includes('@{')) {
    return { valid: false, reason: 'Branch name must not contain "@{"' };
  }

  // Cannot be exactly @
  if (branchName === '@') {
    return { valid: false, reason: 'Branch name must not be "@"' };
  }

  // Component-level checks: no component can start with . or end with .lock
  const components = branchName.split('/');
  for (const component of components) {
    if (component === '') {
      return { valid: false, reason: 'Branch name must not contain consecutive slashes or start/end with "/"' };
    }
    if (component.startsWith('.')) {
      return { valid: false, reason: `Branch name component must not start with "."` };
    }
    if (component.endsWith('.lock')) {
      return { valid: false, reason: `Branch name component must not end with ".lock"` };
    }
  }

  // Reasonable length limit
  if (branchName.length > 255) {
    return { valid: false, reason: 'Branch name must not exceed 255 characters' };
  }

  return { valid: true };
}

// Issue #1482: Validate --base-branch/--target-branch values in an args array
// Used by telegram-bot.mjs for early validation before spawning processes
export function validateBranchInArgs(args) {
  const branchFlags = ['--base-branch', '-b', '--target-branch', '-tb'];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') break;
    for (const flag of branchFlags) {
      if (args[i] === flag && i + 1 < args.length) {
        const v = validateBranchName(args[i + 1]);
        if (!v.valid) return `Invalid ${flag} value: ${v.reason}`;
      } else if (args[i].startsWith(flag + '=')) {
        const v = validateBranchName(args[i].substring(flag.length + 1));
        if (!v.valid) return `Invalid ${flag} value: ${v.reason}`;
      }
    }
  }
  return null;
}

function isMissingOriginBaseRefError(errorOutput, baseBranch) {
  return errorOutput.includes(`origin/${baseBranch}`) && (errorOutput.includes('is not a commit') || errorOutput.includes('not a valid object name') || errorOutput.includes('unknown revision'));
}

function branchGitOptions(cwd) {
  return { ...QUIET_PROBE, cwd, signal: AbortSignal.timeout(120000) };
}

// Never use checkout -B to copy a fork base. A local branch of the same
// name may contain the only reference to unpublished commits (#1772).
async function ensureBaseBranchInFork({ baseBranch, tempDir, log, formatAligned, $, proactive = false, prepareOnly = false }) {
  const remotes = gitOutput(await $(branchGitOptions(tempDir))`git remote`, 'remote list').split(/\r?\n/);
  if (!remotes.includes('upstream')) return null;
  const origin = await $(branchGitOptions(tempDir))`git show-ref --verify --quiet refs/remotes/origin/${baseBranch}`;
  checkSetupTransfer(origin, 'fork base lookup');
  if (origin.code === 0) return null;
  if (origin.code !== 1) throw new Error('Cannot verify the local fork base reference');

  await log(formatAligned('🔄', proactive ? 'Syncing base branch:' : 'Base branch not in fork:', `checking upstream/${baseBranch}`));
  // A broad fetch can leave a stale tracking ref after upstream deletion.
  const ref = 'refs/heads/' + baseBranch;
  const fetchResult = await $(branchGitOptions(tempDir))`git fetch --no-tags upstream ${ref + ':refs/remotes/upstream/' + baseBranch}`;
  checkSetupFetch(fetchResult, 'upstream');
  if (fetchResult.code !== 0) throw new Error('Failed to fetch upstream base branch. Check the requested ref and remote access. ' + setupDiagnostic(fetchResult));
  const sha = gitObjectId(await $(branchGitOptions(tempDir))`git rev-parse --verify refs/remotes/upstream/${baseBranch}`, 'upstream base');
  if (prepareOnly) return sha;

  await log(formatAligned('🔄', 'Pushing to fork:', `${baseBranch} branch`));
  let pushed;
  try {
    // An empty expected value permits creation only, even if a concurrent
    // writer created the branch after the local clone was fetched.
    pushed = await $(branchGitOptions(tempDir))`git push ${'--force-with-lease=' + ref + ':'} origin ${sha + ':' + ref}`;
  } catch {
    // The server may already have committed the update. Read back once.
  }
  let verified = false;
  try {
    const readback = await $(branchGitOptions(tempDir))`git ls-remote --refs origin ${ref}`;
    verified = completeGitOutput(readback) && readback.stdout.toString().trim() === sha + '\t' + ref;
  } catch {
    // Preserve uncertainty without publishing a credential-bearing URL.
  }
  if (!verified) throw new Error('Fork base update unverified. Check the remote branch before retrying.');
  if (!completeGitOutput(pushed)) await log('Fork base push lacked a clean receipt. Verified the requested commit on the fork.', { level: 'warning' });
  await log(formatAligned('✅', 'Fork updated:', `Custom base branch ${baseBranch} verified on fork`));
  return sha;
}

export async function createOrCheckoutBranch({ isContinueMode, prBranch, issueNumber, tempDir, defaultBranch, argv, log, formatAligned, $, crypto, owner, repo, prNumber }) {
  const prepareOnly = isPrepareOnly(argv);
  // Create a branch for the issue or checkout existing PR branch
  let branchName;
  let checkoutResult;
  // Tracked across the create path so the error handler can report the real
  // root cause when branch creation fails from a missing base branch (issue #1959).
  let baseBranchForError = null;
  let branchSourceForError = null;

  if (isContinueMode && prBranch) {
    // Continue mode: checkout existing PR branch
    if (!validateBranchName(prBranch).valid) throw new Error('Invalid PR branch name');
    branchName = prBranch;
    const repository = await import('./repository.mjs');
    const { checkoutPrBranch } = repository;
    // Pass prNumber to enable PR refs fallback (refs/pull/{number}/head) when fork checkout fails
    checkoutResult = await checkoutPrBranch(tempDir, branchName, null, null, prNumber);
  } else {
    if (argv.autoContinue && issueNumber) await guardIssueCreation({ $, owner, repo, issueNumber });
    // Traditional mode: create new branch for issue
    const randomHex = crypto.randomBytes(6).toString('hex');
    branchName = `issue-${issueNumber}-${randomHex}`;

    // Use user-specified base branch if provided, otherwise use repository default
    const baseBranch = argv.baseBranch || defaultBranch;
    const branchSource = argv.baseBranch ? 'custom' : 'default';
    baseBranchForError = baseBranch;
    branchSourceForError = branchSource;

    // Defense-in-depth: validate base branch name even if already validated at CLI parsing (issue #1482)
    const baseBranchValidation = validateBranchName(baseBranch);
    if (!baseBranchValidation.valid) {
      throw new Error(`Invalid base branch: ${baseBranchValidation.reason}`);
    }

    await log(`\n${formatAligned('🌿', 'Creating branch:', `${branchName} from ${baseBranch} (${branchSource})`)}`);

    // Issue #1772: when a custom base branch is requested in fork mode, proactively copy it from
    // upstream to the fork before branch creation. The fork's `gh repo fork` snapshot may pre-date
    // upstream's custom branches, so we cannot assume origin already has the requested base.
    const sync = { baseBranch, tempDir, log, formatAligned, $, prepareOnly };
    const proactive = Boolean(argv.baseBranch && baseBranch !== defaultBranch && !prepareOnly);
    const copied = proactive && (await ensureBaseBranchInFork({ ...sync, proactive }));
    const checkout = source => $(branchGitOptions(tempDir))`git checkout -b ${branchName} ${source}`;
    checkoutResult = await checkout(copied || `refs/remotes/origin/${baseBranch}`);
    checkSetupTransfer(checkoutResult, 'branch creation');
    if (!proactive && checkoutResult.code !== 0 && isMissingOriginBaseRefError(commandOutput(checkoutResult), baseBranch)) {
      const fetched = await ensureBaseBranchInFork(sync);
      if (fetched) checkoutResult = await checkout(fetched);
    }
  }

  checkSetupTransfer(checkoutResult, 'branch checkout');
  if (checkoutResult.code !== 0) {
    const errorOutput = commandOutput(checkoutResult) || 'Unknown error';
    if (/index\.lock['"]?: File exists/i.test(errorOutput)) {
      throw new Error('Git checkout blocked by index.lock. Check for an active Git writer before resuming. ' + setupDiagnostic(errorOutput));
    }
    await log('');

    if (isContinueMode) {
      const branchErrors = await import('./branch-errors.mjs');
      const { handleBranchCheckoutError } = branchErrors;
      await handleBranchCheckoutError({
        branchName,
        prNumber,
        errorOutput,
        issueUrl: argv['issue-url'] || argv._?.[0],
        owner,
        repo,
        tempDir,
        argv,
        formatAligned,
        log,
        $,
      });
    } else {
      const branchErrors = await import('./branch-errors.mjs');
      const { handleBranchCreationError } = branchErrors;
      await handleBranchCreationError({
        branchName,
        errorOutput,
        tempDir,
        owner,
        repo,
        baseBranch: baseBranchForError,
        branchSource: branchSourceForError,
        formatAligned,
        log,
      });
    }

    await log('');
    await log(`  📂 Working directory: ${tempDir}`);
    throw new Error('Branch operation failed');
  }

  // CRITICAL: Verify the branch was checked out and we switched to it
  await log(`${formatAligned('🔍', 'Verifying:', isContinueMode ? 'Branch checkout...' : 'Branch creation...')}`);
  const verifyResult = await $(branchGitOptions(tempDir))`git branch --show-current`;

  if (!completeGitOutput(verifyResult) || !verifyResult.stdout.toString().trim()) {
    await log('');
    await log(`${formatAligned('❌', 'BRANCH VERIFICATION FAILED', '')}`, { level: 'error' });
    await log('');
    await log('  🔍 What happened:');
    await log(`     Unable to verify branch after ${isContinueMode ? 'checkout' : 'creation'} attempt.`);
    await log('');
    await log('  🔧 Debug commands to try:');
    await log(`     cd ${shellQuote(tempDir)} && git branch -a`);
    await log(`     cd ${shellQuote(tempDir)} && git status`);
    await log('');
    throw new Error('Branch verification failed');
  }

  const actualBranch = verifyResult.stdout.toString().trim();
  if (actualBranch !== branchName) {
    // Branch wasn't actually created/checked out or we didn't switch to it
    const branchErrors = await import('./branch-errors.mjs');
    const { handleBranchVerificationError } = branchErrors;
    await handleBranchVerificationError({
      isContinueMode,
      branchName,
      actualBranch,
      prNumber,
      owner,
      repo,
      tempDir,
      formatAligned,
      log,
      $,
    });
    throw new Error('Branch verification mismatch');
  }

  if (isContinueMode) {
    await log(`${formatAligned('✅', 'Branch checked out:', branchName)}`);
    await log(`${formatAligned('✅', 'Current branch:', actualBranch)}`);
    if (argv.verbose) {
      await log('   Branch operation: Checkout existing PR branch', { verbose: true });
      await log(`   Branch verification: ${actualBranch === branchName ? 'Matches expected' : 'MISMATCH!'}`, {
        verbose: true,
      });
    }
  } else {
    await log(`${formatAligned('✅', 'Branch created:', branchName)}`);
    await log(`${formatAligned('✅', 'Current branch:', actualBranch)}`);
    if (argv.verbose) {
      await log('   Branch operation: Create new branch', { verbose: true });
      await log(`   Branch verification: ${actualBranch === branchName ? 'Matches expected' : 'MISMATCH!'}`, {
        verbose: true,
      });
    }
  }

  return branchName;
}
