#!/usr/bin/env node
import { completeGitOutput, gitObjectId, gitOutput } from '../../git/verified-output.mjs';
import { remoteRepositoryPath } from '../../git-hosting/push-repository.mjs';
import { sameRepositoryPath } from './repository-names.mjs';
import { validateBranchName } from './branch.mjs';
import { parseCloudUrl, validPath } from '../../git-hosting/hosts.mjs';
import { repositoryUrl as hostingRepositoryUrl } from '../../git-hosting/context.mjs';
import { checkSetupFetch, repositoryFailure } from '../../runtime/errors/repository-setup-failure.mjs';
import { commandOutput } from '../../runtime/errors/transient-errors.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';
import { isPrepareOnly } from '../../formal-ai/index.mjs';

// Fork upstream-sync module for the solve command.
// Extracted from lib/github/repositories/repository.mjs to keep files under 1500 lines (#1893).

// Use use-m to dynamically import modules for cross-runtime compatibility
// Check if use is already defined globally (when imported from solve.mjs)
// If not, fetch it (when running standalone)
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const use = globalThis.use;

// Use command-stream for consistent $ behavior; wrap with rate-limit retry (#1726)
import { wrapDollarWithGhRetry } from '../rate-limit.mjs';
const { QUIET_PROBE } = await import('../../runtime/quiet-probe.mjs'); // issue #2130: keep read-only probe payloads out of the attached log
const defaultRunner = wrapDollarWithGhRetry((await use('command-stream')).$);

// Import shared library functions
const lib = await import('../../../lib.mjs');
const { formatAligned } = lib;

// Import exit handler
import { safeExit as exit } from '../../runtime/exit-handler.mjs';

// Issue #1893: helpers that decide whether the fork's default branch may be
// pushed and that distinguish a permission-denied rejection from a genuine
// fork divergence.
const { buildForkDivergenceBlockedReason, buildForkDivergenceFailureActionSection, getForkDefaultBranchDivergenceSnapshot, isPermissionDeniedPushError, shouldPushDefaultBranchToFork } = await import('./branch-divergence.mjs');

const probe = cwd => ({ ...QUIET_PROBE, cwd, signal: AbortSignal.timeout(120000) });
const login = result => {
  const value = completeGitOutput(result) && result.stdout.toString().trim();
  return validPath(value) && !value.includes('/') ? value : null;
};

const resolveSolveCommand = argv => {
  const url = String(argv.url || argv['issue-url'] || argv._?.[0] || '').split(/[?#]/)[0];
  return 'solve ' + (/^https:\/\/(?:github\.com|gitlab\.com|bitbucket\.org)\/[\w./-]+$/.test(url) ? url : '<issue-url>');
};

const extractGitHubUrlNumber = argv => {
  const url = String(argv.url || argv['issue-url'] || argv._?.[0] || '');
  const cloud = parseCloudUrl(url);
  if (cloud?.valid && cloud.number) return { type: cloud.type === 'pull' ? 'pulls' : 'issues', number: String(cloud.number) };
  const match = url.match(/github\.com\/[^/]+\/[^/]+\/(issues|pull)\/(\d+)/i);
  return match ? { type: match[1] === 'pull' ? 'pulls' : 'issues', number: match[2] } : null;
};

const resolveTaskRequester = async ({ $, owner, repo, argv }) => {
  const target = extractGitHubUrlNumber(argv);
  if (!target) return null;
  return login(await $(probe())`gh api repos/${owner}/${repo}/${target.type}/${target.number} --jq .user.login`);
};

const logForkDivergenceDetails = async ({ snapshot, currentUser, taskRequester, solveCommand, log, includeAction = true }) => {
  await log('');
  await log('  🔍 What happened:');
  await log(`     Git rejected updating ${snapshot.forkedRepo}:${snapshot.branchName} while trying to sync it with ${snapshot.upstreamRepo}:${snapshot.branchName}.`);
  await log('');
  await log('  📦 Current state:');
  await log(`     Fork: ${snapshot.forkedRepo}`);
  await log(`     Upstream: ${snapshot.upstreamRepo}`);
  await log(`     Branch: ${snapshot.branchName}`);
  if (currentUser) await log(`     Authenticated user: ${currentUser}`);
  if (taskRequester) await log(`     Task requester: ${taskRequester}`);
  if (snapshot.compareUrl) await log(`     Compare: ${snapshot.compareUrl}`);

  if (snapshot.fetchError || snapshot.inspectError) {
    await log('');
    await log('  ⚠️  Safety check incomplete:');
    await log(`     ${snapshot.fetchError || snapshot.inspectError}`);
    await log('     Hive Mind cannot prove whether force-with-lease would overwrite fork-only commits.');
  } else {
    await log(`     Fork-only commits: ${snapshot.forkUniqueCount ?? 'unknown'}`);
    await log(`     Upstream-only commits missing from fork: ${snapshot.upstreamUniqueCount ?? 'unknown'}`);
    if ((snapshot.forkUniqueCount ?? 0) > 0) {
      await log('');
      await log('  ⚠️  Commits that would be lost from the fork default branch:');
      for (const commit of snapshot.uniqueCommits) {
        await log(`     - ${commit.shortSha || commit.sha} ${commit.author || 'unknown author'} ${commit.subject || 'no subject'}`);
      }
      if (snapshot.uniqueCommits.length < snapshot.forkUniqueCount) {
        await log(`     - ... ${snapshot.forkUniqueCount - snapshot.uniqueCommits.length} more commit(s) not shown`);
      }
    } else {
      await log('');
      await log('  ✅ Safety check:');
      await log(`     No commits unique to ${snapshot.forkRef} were found.`);
    }
  }

  const actionSection = buildForkDivergenceFailureActionSection({ snapshot, currentUser, taskRequester, solveCommand });
  if (includeAction) {
    await log('');
    await log('  🔧 GitHub comment guidance:');
    for (const line of actionSection.split('\n')) {
      await log(`     ${line}`);
    }
  }
  await log('');
  return actionSection;
};

// The local default branch may be the last reference to unpublished work.
// Never switch the active branch or reset the worktree to match upstream.
async function advanceLocalDefault({ $, tempDir, branch, ref, sha, log }) {
  const active = gitOutput(await $(probe(tempDir))`git branch --show-current`, 'current branch').trim();
  if (active === branch) {
    const status = await $(probe(tempDir))`git status --porcelain`;
    if (!completeGitOutput(status) || status.stdout.toString().trim()) {
      await log('Local default branch left unchanged. Preserve pending edits before updating it.', { level: 'warning' });
      return;
    }
    await $(probe(tempDir))`git merge --ff-only ${sha}`;
  } else {
    // Git refuses a non-fast-forward or a branch checked out in another worktree.
    await $(probe(tempDir))`git fetch --no-tags . ${sha + ':' + ref}`;
  }
  const tip = await $(probe(tempDir))`git rev-parse --verify ${ref}`;
  if (!completeGitOutput(tip) || tip.stdout.toString().trim() !== sha) {
    await log('Local default branch could not be fast-forwarded. Inspect its commits before further updates.', { level: 'warning' });
  }
}

async function publishDefault({ $, tempDir, ref, sha, log, expected }) {
  const update = sha + ':' + ref;
  let result;
  try {
    result = expected ? await $(probe(tempDir))`git push ${'--force-with-lease=' + ref + ':' + expected} origin ${update}` : await $(probe(tempDir))`git push origin ${update}`;
  } catch {
    // A server may commit the update before the connection is lost.
  }
  try {
    const receipt = await $(probe(tempDir))`git ls-remote --refs origin ${ref}`;
    if (completeGitOutput(receipt) && receipt.stdout.toString().trim() === sha + '\t' + ref) {
      if (!completeGitOutput(result)) await log('Fork push lacked a clean response. Verified the requested commit on the fork.', { level: 'warning' });
      return { verified: true };
    }
  } catch {
    // Leave the update unconfirmed. Never repeat a write based on missing evidence.
  }
  const rejected = result?.code === 1 && completeGitOutput({ ...result, code: 0 });
  return { verified: false, rejected, detail: commandOutput(result) };
}

export const setupUpstreamAndSync = async (tempDir, forkedRepo, upstreamRemote, owner, repo, argv, { $ = defaultRunner, log = lib.log, safeExit = exit } = {}) => {
  if (!forkedRepo || !upstreamRemote) return;
  const matches = (result, name) => completeGitOutput(result) && sameRepositoryPath(remoteRepositoryPath(result.stdout.toString()), name);
  if (!sameRepositoryPath(upstreamRemote, owner + '/' + repo) || sameRepositoryPath(upstreamRemote, forkedRepo)) return safeExit(1, 'Repository setup failed - unexpected fork or upstream identity');
  await log(formatAligned('🔗', 'Setting upstream:', upstreamRemote));
  const remotes = gitOutput(await $(probe(tempDir))`git remote`, 'remote list').split(/\r?\n/);
  if (!remotes.includes('upstream')) await $(probe(tempDir))`git remote add upstream ${hostingRepositoryUrl(upstreamRemote)}.git`;
  if (!matches(await $(probe(tempDir))`git remote get-url --all upstream`, upstreamRemote)) return safeExit(1, 'Repository setup failed - cannot verify upstream remote');
  if (isPrepareOnly(argv)) return;
  if (!matches(await $(probe(tempDir))`git remote get-url --all origin`, forkedRepo)) return safeExit(1, 'Repository setup failed - cannot verify origin remote');

  const info = await $(probe(tempDir))`gh api repos/${owner}/${repo} --jq .default_branch`;
  const branch = completeGitOutput(info) && info.stdout.toString().replace(/\r?\n$/, '');
  if (!validateBranchName(branch).valid) return log('Cannot verify the upstream default branch. Check repository access before syncing the fork.', { level: 'warning' });
  const ref = 'refs/heads/' + branch;
  const fetched = await $(probe(tempDir))`git fetch --no-tags upstream ${ref + ':refs/remotes/upstream/' + branch}`;
  checkSetupFetch(fetched, 'upstream');
  if (fetched.code !== 0) return log(repositoryFailure('upstream default branch fetch', fetched), { level: 'warning' });
  const sha = gitObjectId(await $(probe(tempDir))`git rev-parse --verify refs/remotes/upstream/${branch}`, 'upstream default');
  await advanceLocalDefault({ $, tempDir, branch, ref, sha, log });

  const currentUser = login(await $(probe(tempDir))`gh api user --jq .login`);
  const decision = shouldPushDefaultBranchToFork({ currentUser, forkedRepo });
  if (!decision.shouldPush) return log('Skipping fork push. Ownership check returned ' + decision.reason + '.', { level: currentUser ? 'info' : 'warning' });
  if (!matches(await $(probe(tempDir))`git remote get-url --push --all origin`, forkedRepo)) return safeExit(1, 'Repository setup failed - cannot verify fork push destination');
  const target = { $, tempDir, ref, sha, log };
  const first = await publishDefault(target);
  if (!first.verified) {
    if (isPermissionDeniedPushError(first.detail)) return log('No push access to the fork default branch. Continuing on the PR branch.', { level: 'warning' });
    if (!first.rejected || !/\[rejected\].*\((?:non-fast-forward|fetch first)\)/i.test(first.detail)) return safeExit(1, repositoryFailure('unverified fork push', first.detail));
    const snapshot = await getForkDefaultBranchDivergenceSnapshot({ $, tempDir, branchName: branch, forkedRepo, upstreamRepo: upstreamRemote });
    if (snapshot.fetchError) checkSetupFetch({ code: 1, stderr: snapshot.fetchError }, 'fork comparison');
    if (snapshot.upstreamHead && snapshot.upstreamHead !== sha) snapshot.inspectError = 'Upstream changed during fork inspection. Check both branches before retrying.';
    const allow = argv.allowForkDivergenceResolutionUsingForcePushWithLease === true && !snapshot.inspectError && !snapshot.fetchError && snapshot.forkHead && snapshot.upstreamHead === sha;
    const taskRequester = await resolveTaskRequester({ $, owner, repo, argv });
    const failureActionSection = await logForkDivergenceDetails({ snapshot, currentUser, taskRequester, solveCommand: resolveSolveCommand(argv), log, includeAction: !allow });
    if (!allow) return safeExit(1, buildForkDivergenceBlockedReason({ snapshot }), { failureActionSection });
    const forced = await publishDefault({ ...target, expected: snapshot.forkHead });
    if (!forced.verified) return safeExit(1, repositoryFailure('unverified fork push with lease', forced.detail), { failureActionSection });
  }
  // A lost push response can leave origin/<branch> stale, even on success.
  // Refresh the exact ref used by createOrCheckoutBranch.
  const refresh = await $(probe(tempDir))`git fetch --no-tags origin ${ref + ':refs/remotes/origin/' + branch}`;
  checkSetupFetch(refresh, 'origin');
  if (refresh.code !== 0 || gitObjectId(await $(probe(tempDir))`git rev-parse --verify refs/remotes/origin/${branch}`, 'fork default') !== sha) return safeExit(1, 'Repository setup failed - fork tracking branch changed or could not be verified');
  await log(formatAligned('✅', 'Fork updated:', 'Verified default branch on fork and local tracking ref'));
};
