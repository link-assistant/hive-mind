import { completeGitOutput, gitObjectId } from '../../git/verified-output.mjs';
import { sanitizeTerminalText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { setupDiagnostic } from '../../runtime/errors/repository-setup-failure.mjs';
import { QUIET_PROBE } from '../../runtime/quiet-probe.mjs';
import { validPath } from '../../git-hosting/hosts.mjs';
import { shellQuote } from '../../runtime/shell-command.mjs';
import { namespaceOf } from './repository-names.mjs';
import { branchUrlFor, currentHost, repositoryUrl as hostingRepositoryUrl } from '../../git-hosting/context.mjs';
import { commandOutput, isGitHubServerError } from '../../runtime/errors/transient-errors.mjs';

const probe = cwd => ({ ...QUIET_PROBE, cwd, signal: AbortSignal.timeout(120000) });
const countOf = result => {
  const value = completeGitOutput(result) && result.stdout.toString().trim();
  return /^(?:0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
};
const outputOf = result => setupDiagnostic(commandOutput(result));
const displayArg = value => (/^[a-zA-Z0-9_./-]+$/.test(value) ? value : shellQuote(value));
const completeCount = value => Number.isSafeInteger(value) && value >= 0;
const completeSha = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

async function compareHeads($, tempDir, localSha, remoteSha) {
  const ahead = countOf(await $(probe(tempDir))`git rev-list --count ${remoteSha}..${localSha}`);
  const behind = countOf(await $(probe(tempDir))`git rev-list --count ${localSha}..${remoteSha}`);
  if (ahead === null || behind === null || (ahead === 0 && behind === 0) !== (localSha === remoteSha)) throw new Error('Inconsistent branch comparison');
  return { ahead, behind };
}

const shortSha = sha => (sha ? String(sha).slice(0, 12) : null);

export const FORK_DIVERGENCE_RESOLUTION_OPTION = '--allow-fork-divergence-resolution-using-force-push-with-lease';

const encodeRefForGitHubUrl = ref =>
  encodeURI(String(ref || ''))
    .replaceAll('#', '%23')
    .replaceAll('?', '%3F');

const firstLine = value =>
  String(value || '')
    .split('\n')
    .map(line => line.trim())
    .find(Boolean) || '';

const sameLogin = (left, right) => Boolean(left && right && String(left).toLowerCase() === String(right).toLowerCase());

const formatCommitLine = commit => {
  const sha = commit?.shortSha || shortSha(commit?.sha) || 'unknown';
  const author = String(commit?.author || 'unknown author').trim();
  const subject = String(commit?.subject || 'no subject').trim();
  return `${sha} ${author} ${subject}`;
};

const formatCommitBullets = commits => {
  const safeCommits = Array.isArray(commits) ? commits : [];
  if (safeCommits.length === 0) return ['- No fork-only commits were returned by the inspection.'];
  return safeCommits.map(commit => `- \`${formatCommitLine(commit)}\``);
};

const buildForkCompareUrl = ({ upstreamRepo, forkedRepo, branchName }) => {
  const [upstreamOwner, upstreamName] = String(upstreamRepo || '').split('/');
  const [forkOwner] = String(forkedRepo || '').split('/');
  if (!upstreamOwner || !upstreamName || !forkOwner || !branchName) return null;
  if (currentHost().name !== 'github') return null;
  return `${hostingRepositoryUrl(upstreamRepo)}/compare/${encodeRefForGitHubUrl(branchName)}...${encodeRefForGitHubUrl(`${forkOwner}:${branchName}`)}`;
};

const normalizeForkDivergenceSnapshot = (snapshot = {}) => {
  const branchName = snapshot.branchName || 'the default branch';
  const upstreamRepo = snapshot.upstreamRepo || 'the upstream repository';
  const forkedRepo = snapshot.forkedRepo || 'the fork repository';
  const forkRef = snapshot.forkRef || `origin/${branchName}`;
  const upstreamRef = snapshot.upstreamRef || `upstream/${branchName}`;
  const compareUrl = snapshot.compareUrl || buildForkCompareUrl({ upstreamRepo, forkedRepo, branchName });
  const uniqueCommits = Array.isArray(snapshot.uniqueCommits) ? snapshot.uniqueCommits : [];

  return {
    ...snapshot,
    branchName,
    upstreamRepo,
    forkedRepo,
    forkRef,
    upstreamRef,
    compareUrl,
    uniqueCommits,
    forkUniqueCount: completeCount(snapshot.forkUniqueCount) ? snapshot.forkUniqueCount : null,
    upstreamUniqueCount: completeCount(snapshot.upstreamUniqueCount) ? snapshot.upstreamUniqueCount : null,
  };
};

const buildActorLine = ({ currentUser, taskRequester }) => {
  if (sameLogin(currentUser, taskRequester)) {
    return `Hive Mind is authenticated as \`${currentUser}\`, the same GitHub user that requested this task.`;
  }

  if (currentUser && taskRequester) {
    return `Hive Mind is authenticated as \`${currentUser}\`; the task requester is \`${taskRequester}\`.`;
  }

  if (currentUser) {
    return `Hive Mind is authenticated as \`${currentUser}\`; the task requester could not be resolved.`;
  }

  if (taskRequester) {
    return `The task requester is \`${taskRequester}\`; the authenticated Hive Mind user could not be resolved.`;
  }

  return 'Hive Mind could not resolve the authenticated user or task requester.';
};

const buildManualForkRepairCommands = ({ snapshot, solveCommand }) => {
  const { branchName, forkedRepo, upstreamRef } = snapshot;
  const commands = ['```bash', `gh repo delete ${displayArg(forkedRepo)} --yes`, `${solveCommand || 'solve <issue-url>'}`, '', '# Manual branch repair after preserving any fork-only commits:', 'git fetch upstream', `git reset --hard ${displayArg(upstreamRef)}`, `git push --force-with-lease origin ${displayArg(branchName)}`, '```'];
  return commands.join('\n');
};

export async function getForkDefaultBranchDivergenceSnapshot({ $, tempDir, branchName, forkedRepo, upstreamRepo }) {
  const forkRef = `origin/${branchName}`;
  const upstreamRef = `upstream/${branchName}`;
  const compareUrl = buildForkCompareUrl({ upstreamRepo, forkedRepo, branchName });

  const snapshot = { branchName, forkedRepo, upstreamRepo, forkRef, upstreamRef, compareUrl, forkUniqueCount: null, upstreamUniqueCount: null, uniqueCommits: [] };
  try {
    const forkFetch = await $(probe(tempDir))`git fetch origin refs/heads/${branchName}:refs/remotes/origin/${branchName}`;
    if (!completeGitOutput(forkFetch)) return { ...snapshot, fetchError: outputOf(forkFetch) || 'Incomplete fork fetch' };
    const upstreamFetch = await $(probe(tempDir))`git fetch upstream refs/heads/${branchName}:refs/remotes/upstream/${branchName}`;
    if (!completeGitOutput(upstreamFetch)) return { ...snapshot, fetchError: outputOf(upstreamFetch) || 'Incomplete upstream fetch' };
    const forkHead = gitObjectId(await $(probe(tempDir))`git rev-parse refs/remotes/${forkRef}`, 'fork head');
    const upstreamHead = gitObjectId(await $(probe(tempDir))`git rev-parse refs/remotes/${upstreamRef}`, 'upstream head');
    const { ahead, behind } = await compareHeads($, tempDir, forkHead, upstreamHead);
    const commits = await $(probe(tempDir))`git log --format=%H%x09%an%x09%s --max-count=20 ${upstreamHead}..${forkHead}`;
    if (!completeGitOutput(commits)) return { ...snapshot, inspectError: 'Incomplete fork commit listing' };
    const uniqueCommits = commits.stdout
      .toString()
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const [sha, author, ...subject] = line.split('\t');
        if (!completeSha(sha) || !author || !subject.length) throw new Error('Invalid fork commit record');
        return { sha, shortSha: shortSha(sha), author: setupDiagnostic(author), subject: setupDiagnostic(subject.join(' ')) };
      });
    if (uniqueCommits.length !== Math.min(20, ahead) || new Set(uniqueCommits.map(c => c.sha)).size !== uniqueCommits.length) return { ...snapshot, inspectError: 'Inconsistent fork commit listing' };
    return { ...snapshot, forkHead, upstreamHead, forkUniqueCount: ahead, upstreamUniqueCount: behind, uniqueCommits, inspectError: null };
  } catch {
    return { ...snapshot, inspectError: 'Could not verify both branch tips and their histories' };
  }
}

export function buildForkDivergenceBlockedReason({ snapshot }) {
  const details = normalizeForkDivergenceSnapshot(snapshot);
  const lines = ['Repository setup halted - fork divergence requires user decision.', `Fork: ${details.forkedRepo}`, `Upstream: ${details.upstreamRepo}`, `Branch: ${details.branchName}`];

  if (details.fetchError || details.inspectError) {
    lines.push(`Inspection error: ${details.fetchError || details.inspectError}`);
    lines.push('Hive Mind did not recommend automatic force-with-lease because it could not prove whether fork-only commits would be lost.');
    return lines.join('\n');
  }

  lines.push(`Fork-only commits that would be overwritten: ${details.forkUniqueCount ?? 'unknown'}`);
  lines.push(`Upstream-only commits missing from fork: ${details.upstreamUniqueCount ?? 'unknown'}`);
  if (details.compareUrl) lines.push(`Compare: ${details.compareUrl}`);

  if ((details.forkUniqueCount ?? 0) > 0) {
    lines.push('Fork-only commit list:');
    for (const commit of details.uniqueCommits) {
      lines.push(`- ${formatCommitLine(commit)}`);
    }
  }

  return lines.join('\n');
}

export function buildForkDivergenceFailureActionSection({ snapshot = {}, currentUser = null, taskRequester = null, solveCommand = null } = {}) {
  const details = normalizeForkDivergenceSnapshot(snapshot);
  const actorLine = buildActorLine({ currentUser, taskRequester });
  const sameUser = sameLogin(currentUser, taskRequester);
  const hasInspectionError = Boolean(details.fetchError || details.inspectError || details.forkUniqueCount === null || details.upstreamUniqueCount === null);
  const forkUniqueCount = details.forkUniqueCount;
  const upstreamUniqueCount = details.upstreamUniqueCount;

  const header = ['### What happened', `- Hive Mind checked \`${details.forkRef}\` in \`${details.forkedRepo}\` against \`${details.upstreamRef}\` in \`${details.upstreamRepo}\`.`, `- ${actorLine}`];
  if (details.compareUrl) {
    header.push(`- Compare the branch state: ${details.compareUrl}`);
  }

  if (hasInspectionError) {
    header.push(`- The safety inspection failed: ${details.fetchError || details.inspectError || 'missing commit counts'}`);
    return `${header.join('\n')}

### What you can do
- Hive Mind did not recommend automatic force-with-lease because it could not prove whether fork-only commits would be overwritten.
- Ask a Hive Mind administrator to handle manual recreation or fix of the repository.
- Repository owner path: inspect \`${details.forkedRepo}\`, preserve any needed commits, then recreate or repair the fork default branch.`;
  }

  if (forkUniqueCount === 0) {
    const rerunLine = sameUser ? `Rerun with \`${FORK_DIVERGENCE_RESOLUTION_OPTION}\` to let Hive Mind update \`${details.forkedRepo}\` using \`git push --force-with-lease origin ${displayArg(details.branchName)}\`.` : `Ask a Hive Mind administrator to rerun with \`${FORK_DIVERGENCE_RESOLUTION_OPTION}\` so Hive Mind can update \`${details.forkedRepo}\` using \`git push --force-with-lease origin ${displayArg(details.branchName)}\`.`;

    return `${header.join('\n')}
- GitHub inspection found 0 commit(s) unique to \`${details.forkRef}\`; \`${details.forkRef}\` is ${upstreamUniqueCount ?? 'an unknown number of'} commit(s) behind \`${details.upstreamRef}\`.

### What you can do
- ${rerunLine}
- Delete or recreate the fork repository, or fix the repository manually, using these commands when you own the fork or are acting as the Hive Mind administrator:

${buildManualForkRepairCommands({ snapshot: details, solveCommand })}`;
  }

  const administratorLine = sameUser ? 'Delete or recreate the fork repository, or fix the repository manually, after preserving the fork-only commits listed above.' : 'Ask a Hive Mind administrator to handle manual recreation or fix of the repository.';

  return `${header.join('\n')}
- \`${details.forkRef}\` has ${forkUniqueCount ?? 'an unknown number of'} commit(s) unique to \`${details.forkRef}\`; replacing it with \`${details.upstreamRef}\` would remove them from the fork default branch history.

### Commits that would be lost
${formatCommitBullets(details.uniqueCommits).join('\n')}

### What you can do
- ${administratorLine}
- Preserve the listed commit(s) first by moving them to another branch, cherry-picking them later, or confirming they are disposable.
- Manual repair example after preserving the listed commits:

${buildManualForkRepairCommands({ snapshot: details, solveCommand })}`;
}

export function classifyPushRejection(errorOutput = '') {
  const normalized = String(errorOutput || '').toLowerCase();

  if (normalized.includes('cannot lock ref') && normalized.includes('reference already exists')) {
    return 'remote-ref-already-exists';
  }

  if (normalized.includes('non-fast-forward') || normalized.includes('not fast-forward') || normalized.includes('fetch first') || normalized.includes('stale info') || normalized.includes('tip of your current branch is behind') || normalized.includes('updates were rejected')) {
    return 'non-fast-forward';
  }

  // Issue #3552: `remote: fatal error in commit_refs` + `[remote rejected] ...
  // (failure)` is GitHub failing on its own side, not a history divergence.
  if (isGitHubServerError(normalized)) {
    return 'github-server-error';
  }

  if (normalized.includes('remote rejected') || normalized.includes('[remote rejected]')) {
    return 'remote-rejected';
  }

  if (normalized.includes('rejected') || normalized.includes('failed to push some refs')) {
    return 'rejected';
  }

  return 'unknown';
}

/**
 * Detect whether a push failure was caused by missing permissions rather than
 * by branch divergence. Git surfaces this as `! [remote rejected] ...
 * (permission denied)` (HTTP 403). This is fundamentally different from a
 * non-fast-forward / divergence rejection: force-pushing or force-with-lease
 * will NOT help because the user simply cannot write to the remote.
 *
 * Issue #1893: when continuing another contributor's fork PR, the maintainer
 * does not own the fork, so pushing the fork's default branch is rejected with
 * "permission denied". The old heuristic matched the substring "rejected" and
 * misclassified this as fork divergence, halting the run and recommending a
 * useless `--allow-fork-divergence-resolution-using-force-push-with-lease`.
 */
export function isPermissionDeniedPushError(errorOutput = '') {
  const normalized = String(errorOutput || '').toLowerCase();
  return normalized.includes('permission denied') || normalized.includes('permission to') || normalized.includes('error: 403') || normalized.includes('the requested url returned error: 403') || (normalized.includes('denied') && normalized.includes('to https://'));
}

/**
 * Decide whether the solver should push the freshly-synced default branch to
 * the fork's `origin` remote.
 *
 * We only push the default branch to keep a fork we OWN in sync with upstream.
 * When continuing someone else's fork PR (the fork belongs to the contributor,
 * not the current user), the maintainer has push rights only to the PR branch
 * (via "Allow edits by maintainers"), never to the fork's default branch.
 * Attempting the push is both impossible (permission denied) and unnecessary,
 * so we skip it. Issue #1893.
 *
 * @param {object} params
 * @param {string|null} params.currentUser - authenticated GitHub login
 * @param {string|null} params.forkedRepo - "owner/name" of the fork (origin)
 * @returns {{ shouldPush: boolean, reason: string, forkOwner: string|null }}
 */
export function shouldPushDefaultBranchToFork({ currentUser, forkedRepo } = {}) {
  const forkOwner = validPath(forkedRepo) && forkedRepo.includes('/') ? namespaceOf(forkedRepo) : null;
  if (currentHost().name === 'bitbucket') return { shouldPush: false, reason: 'workspace-owned', forkOwner };
  if (!forkOwner) return { shouldPush: false, reason: 'fork-owner-unknown', forkOwner: null };
  if (!validPath(currentUser) || currentUser.includes('/')) return { shouldPush: false, reason: 'current-user-unknown', forkOwner };

  if (currentUser.toLowerCase() === forkOwner.toLowerCase()) {
    return { shouldPush: true, reason: 'owns-fork', forkOwner };
  }

  return { shouldPush: false, reason: 'not-fork-owner', forkOwner };
}

export function shouldTreatPushRejectionAsRemoteSynchronized(divergence = null) {
  return divergence?.remoteExists === true && !divergence.fetchError && divergence.ahead === 0 && divergence.behind === 0 && completeSha(divergence.localSha) && divergence.localSha === divergence.remoteSha;
}

export function buildBranchSubjectLinks({ owner, repo, branchName, defaultBranch, forkedRepo = null }) {
  const repository = `${owner}/${repo}`;
  const headRepository = forkedRepo || repository;
  const headOwner = namespaceOf(headRepository);
  const baseBranch = defaultBranch || 'main';
  const compareHead = forkedRepo ? `${headOwner}:${branchName}` : branchName;
  const repositoryUrl = hostingRepositoryUrl(repository);
  const host = currentHost().name;
  let compareUrl = `${repositoryUrl}/compare/${encodeRefForGitHubUrl(baseBranch)}...${encodeRefForGitHubUrl(compareHead)}`;
  if (host !== 'github') {
    // Cross-project comparisons need provider project IDs or commit hashes.
    // Link to the actual base and head instead of guessing at a compare URL.
    if (forkedRepo) compareUrl = branchUrlFor(repository, baseBranch);
    else if (host === 'gitlab') compareUrl = `${repositoryUrl}/-/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(branchName)}`;
    else compareUrl = `${repositoryUrl}/branches/compare/${encodeURIComponent(branchName)}..${encodeURIComponent(baseBranch)}`;
  }

  return {
    repository,
    headRepository,
    baseBranchRef: `${repository}:${baseBranch}`,
    headBranchRef: `${headRepository}:${branchName}`,
    remoteBranchRef: `origin/${branchName}`,
    repositoryUrl,
    branchUrl: branchUrlFor(headRepository, branchName),
    compareUrl,
  };
}

export function buildPushRejectionFailureActionSection({ owner, repo, branchName, defaultBranch, forkedRepo = null }) {
  if (!owner || !repo || !branchName) {
    return `### What you can do
- Inspect the remote branch and compare it with the local branch before retrying.
- If the remote branch already contains the intended commit, rerun the solver.
- If the histories differ, merge or resolve the branch manually, then rerun the solver.`;
  }

  const links = buildBranchSubjectLinks({ owner, repo, branchName, defaultBranch, forkedRepo });

  return `### What you can do
- Inspect the remote branch: ${links.branchUrl}
- Compare the base and head branches: ${links.compareUrl}
- If the remote branch already contains the intended commit, rerun the solver. Matching remote branches are treated as usable after this fix.
- Diverged-history path: merge or resolve \`${links.headBranchRef}\` against \`${links.baseBranchRef}\`, then rerun the solver.`;
}

const GITHUB_STATUS_URL = 'https://www.githubstatus.com';

const isMissingRemoteRefError = text => /couldn't find remote ref|remote branch not found/i.test(String(text || ''));

/**
 * Issue #3552: GitHub failed while committing the ref update. The push was
 * already retried by the git retry wrapper, so the remedy is to wait for
 * GitHub and rerun, never to merge or force anything.
 */
export function buildGitHubServerPushFailureActionSection({ owner, repo, branchName, defaultBranch, forkedRepo = null, branchUrl = null }) {
  const subject = owner && repo && branchName ? buildBranchSubjectLinks({ owner, repo, branchName, defaultBranch, forkedRepo }) : null;
  const links = subject || (branchUrl ? { branchUrl } : null);

  return `### What happened
- GitHub returned an internal error while updating ${subject ? `\`${subject.headBranchRef}\`` : 'the remote branch'} (for example \`remote: fatal error in commit_refs\`), even after automatic retries.
- This is a GitHub-side failure, not a branch divergence: no merge, rebase or force-push is needed.

### What you can do
- Check ${GITHUB_STATUS_URL} for an ongoing Git Operations incident.
- Rerun the solver once GitHub has recovered; a branch that already contains the intended commit is reused automatically.${links ? `\n- Inspect the remote branch: ${links.branchUrl}` : ''}
- If the same error keeps recurring while GitHub reports no incident, contact GitHub Support with the attached log.`;
}

export function buildPushRejectionExplanation({ branchName, isContinueMode, prNumber, divergence = null, owner = null, repo = null, defaultBranch = null, forkedRepo = null, classification = 'unknown' }) {
  const lines = [];

  if (isContinueMode && !prNumber) {
    lines.push('     This run reused an existing issue branch because auto-continue found a matching branch with no PR.');
    lines.push('     It is not a fresh branch created by this run, even though auto-PR creation is running now.');
  } else if (classification === 'remote-ref-already-exists') {
    lines.push('     GitHub rejected the push while creating or updating the remote ref because that ref already exists.');
  } else if (classification === 'github-server-error') {
    lines.push('     GitHub reported an internal error while updating the remote ref; this is a GitHub-side failure, not a branch divergence.');
  } else if (divergence?.remoteExists === null) {
    lines.push('     The remote branch state remains unverified. Check access before retrying.');
  } else if (divergence?.remoteExists === false) {
    // Issue #3552: with no remote branch there is nothing the push could have
    // diverged from, so do not claim the remote changed.
    lines.push('     The push was rejected, but the remote branch does not exist, so this is not a history divergence.');
  } else {
    lines.push('     The remote branch changed after the local branch state used for this push.');
  }

  if (owner && repo) {
    const links = buildBranchSubjectLinks({ owner, repo, branchName, defaultBranch, forkedRepo });
    lines.push(`     Repository: ${links.repositoryUrl}`);
    lines.push(`     Base branch: ${links.baseBranchRef}`);
    lines.push(`     Remote branch: ${links.headBranchRef}`);
    lines.push(`     Branch URL: ${links.branchUrl}`);
    lines.push(`     Compare URL: ${links.compareUrl}`);
  }

  if (divergence?.remoteExists && divergence.ahead !== null && divergence.behind !== null) {
    lines.push(`     Current branch state for ${branchName}: ${divergence.ahead} commit(s) ahead, ${divergence.behind} commit(s) behind origin/${branchName}.`);
    if (divergence.localSha) {
      lines.push(`     Local HEAD: ${shortSha(divergence.localSha)}`);
    }
    if (divergence.remoteSha) {
      lines.push(`     Remote HEAD: ${shortSha(divergence.remoteSha)}`);
    }
    if (shouldTreatPushRejectionAsRemoteSynchronized(divergence)) {
      lines.push('     The remote branch currently matches local HEAD, so this is not a branch divergence.');
    }
  } else if (divergence?.fetchError) {
    lines.push(`     Could not inspect origin/${branchName}: ${divergence.fetchError}`);
    if (divergence.remoteExists === false && isMissingRemoteRefError(divergence.fetchError)) {
      lines.push(`     The remote branch ${branchName} does not exist, so no remote commit is involved.`);
    }
  }

  return lines;
}

export async function logRecoverablePushRejection({ log, formatAligned, branchName, isContinueMode, prNumber, divergence, owner, repo, defaultBranch, forkedRepo, classification }) {
  const links = buildBranchSubjectLinks({ owner, repo, branchName, defaultBranch, forkedRepo });

  await log('');
  await log(formatAligned('⚠️', 'PUSH REPORTED FAILURE:', 'Remote branch already matches local HEAD'), { level: 'warning' });
  await log('');
  await log('  🔍 What happened:');
  for (const line of buildPushRejectionExplanation({
    branchName,
    isContinueMode,
    prNumber,
    divergence,
    owner,
    repo,
    defaultBranch,
    forkedRepo,
    classification,
  })) {
    await log(line);
  }
  await log('');
  await log('  ✅ Recovery:');
  await log(`     The branch is available at ${links.branchUrl}.`);
  await log('     Continuing with PR creation because no local commit would be lost.');
  await log('');

  return links;
}

export async function logBlockingPushRejection({ log, formatAligned, branchName, isContinueMode, prNumber, divergence, owner, repo, defaultBranch, forkedRepo, classification }) {
  const links = buildBranchSubjectLinks({ owner, repo, branchName, defaultBranch, forkedRepo });
  const isRefCollision = classification === 'remote-ref-already-exists';
  // Issue #3552: without a remote branch there are no two histories to differ.
  const remoteMissing = !isRefCollision && divergence?.remoteExists === false;
  const unknown = divergence?.remoteExists == null;
  const headline = unknown ? 'Unable to verify the remote branch' : isRefCollision ? 'Remote ref already exists and differs from local branch' : remoteMissing ? 'Remote did not accept the branch' : 'Local and remote branch histories differ';

  await log('');
  await log(formatAligned('❌', isRefCollision ? 'REMOTE BRANCH COLLISION:' : 'PUSH REJECTED:', headline), { level: 'error' });
  await log('');
  await log('  🔍 What happened:');
  if (unknown) {
    await log('     The push failed and the remote could not be verified. Check access and compare the branch tips.');
  } else if (isRefCollision) {
    await log(`     GitHub rejected creation or update of ${links.headBranchRef} because that remote ref already exists.`);
    await log('     The existing remote branch does not match this local branch, so hive-mind cannot assume it is safe to continue.');
  } else if (remoteMissing) {
    await log(`     The remote rejected creating ${links.headBranchRef}, and that branch could not be found on the remote afterwards.`);
  } else {
    await log(`     Git rejected updating ${links.headBranchRef} from this local branch.`);
    await log('     The local and remote histories are not in a state that a normal push can update safely.');
  }
  for (const line of buildPushRejectionExplanation({
    branchName,
    isContinueMode,
    prNumber,
    divergence,
    owner,
    repo,
    defaultBranch,
    forkedRepo,
    classification,
  })) {
    await log(line);
  }
  await log('');
  await log('  💡 Why we cannot fix this automatically:');
  await log('     • We never use force push to preserve history');
  await log('     • We never use rebase or reset to avoid altering git history');
  await log(`     • Manual review is required before changing ${links.headBranchRef}`);
  await log('');
  await log('  🔧 How to fix:');
  await log(`     1. Inspect the remote branch: ${links.branchUrl}`);
  await log(`     2. Compare base and head: ${links.compareUrl}`);
  await log('     3. Clone the repository and checkout the branch:');
  await log(`        git clone ${hostingRepositoryUrl(links.headRepository)}.git`);
  await log(`        cd ${links.headRepository.split('/').at(-1)}`);
  await log(`        git checkout ${displayArg(branchName)}`);
  await log('');
  await log('     4. Merge the remote branch state, resolve conflicts if any, then push:');
  await log(`        git pull origin ${displayArg(branchName)}`);
  await log(`        git push origin ${displayArg(branchName)}`);
  await log('');
  await log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  await log('');

  return {
    links,
    failureActionSection: buildPushRejectionFailureActionSection({ owner, repo, branchName, defaultBranch, forkedRepo }),
  };
}

export async function logGitHubServerPushFailure({ log, formatAligned, branchName, isContinueMode, prNumber, divergence, owner, repo, defaultBranch, forkedRepo, errorOutput }) {
  const links = buildBranchSubjectLinks({ owner, repo, branchName, defaultBranch, forkedRepo });

  await log('');
  await log(formatAligned('❌', 'GITHUB SERVER ERROR:', 'GitHub failed to update the remote branch'), { level: 'error' });
  await log('');
  await log('  🔍 What happened:');
  await log(`     GitHub could not update ${links.headBranchRef}, and the automatic push retries did not get past it.`);
  await log('     GitHub output:');
  for (const line of sanitizeTerminalText(errorOutput)
    .replaceAll('~~~', '~ ~ ~')
    .replaceAll('```', '` ` `')
    .slice(0, 2000)
    .split('\n')
    .map(line => line.trimEnd())
    .filter(Boolean)) {
    await log(`       ${line}`);
  }
  for (const line of buildPushRejectionExplanation({
    branchName,
    isContinueMode,
    prNumber,
    divergence,
    owner,
    repo,
    defaultBranch,
    forkedRepo,
    classification: 'github-server-error',
  })) {
    await log(line);
  }
  await log('');
  await log('  🔧 How to fix:');
  await log(`     1. Check ${GITHUB_STATUS_URL} for an ongoing Git Operations incident.`);
  await log('     2. Rerun the solver once GitHub has recovered. No merge, rebase or force-push is needed.');
  await log(`     3. If it keeps failing while GitHub reports no incident, contact GitHub Support with this log.`);
  await log('');
  await log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  await log('');

  return {
    links,
    failureActionSection: buildGitHubServerPushFailureActionSection({ owner, repo, branchName, defaultBranch, forkedRepo }),
  };
}

export async function handleRejectedPushForAutoPr({ errorOutput, $, tempDir, log, formatAligned, branchName, isContinueMode, prNumber, owner, repo, defaultBranch, forkedRepo }) {
  const classification = classifyPushRejection(errorOutput);
  if (classification === 'unknown') {
    return {
      handled: false,
      branchReadyForPrCreation: false,
      recoveredFromPushRejection: false,
    };
  }

  const divergence = await getRemoteBranchDivergenceSnapshot({ $, tempDir, branchName });
  await log(`   Push rejection classification: ${classification}; remote branch ${divergence.remoteExists ? `exists (ahead=${divergence.ahead}, behind=${divergence.behind})` : `not inspectable (${firstLine(divergence.fetchError) || 'unknown'})`}`, { verbose: true });

  if (shouldTreatPushRejectionAsRemoteSynchronized(divergence)) {
    await logRecoverablePushRejection({
      log,
      formatAligned,
      branchName,
      isContinueMode,
      prNumber,
      divergence,
      owner,
      repo,
      defaultBranch,
      forkedRepo,
      classification,
    });
    return {
      handled: true,
      branchReadyForPrCreation: true,
      recoveredFromPushRejection: true,
    };
  }

  if (classification === 'github-server-error') {
    const { links, failureActionSection } = await logGitHubServerPushFailure({
      log,
      formatAligned,
      branchName,
      isContinueMode,
      prNumber,
      divergence,
      owner,
      repo,
      defaultBranch,
      forkedRepo,
      errorOutput,
    });
    const error = new Error(`GitHub server error while pushing ${links.headBranchRef}; compare ${links.compareUrl} and inspect ${links.branchUrl}`);
    error.hiveMindUserFacingLogged = true;
    error.failureActionSection = failureActionSection;
    throw error;
  }

  const { links, failureActionSection } = await logBlockingPushRejection({
    log,
    formatAligned,
    branchName,
    isContinueMode,
    prNumber,
    divergence,
    owner,
    repo,
    defaultBranch,
    forkedRepo,
    classification,
  });
  const error = new Error(`Push rejected for ${links.headBranchRef}; compare ${links.compareUrl} and inspect ${links.branchUrl}`);
  error.hiveMindUserFacingLogged = true;
  error.failureActionSection = failureActionSection;
  throw error;
}

export async function getRemoteBranchDivergenceSnapshot({ $, tempDir, branchName }) {
  const unavailable = { remoteExists: null, ahead: null, behind: null };
  try {
    const fetchResult = await $(probe(tempDir))`git fetch origin refs/heads/${branchName}:refs/remotes/origin/${branchName}`;
    if (!completeGitOutput(fetchResult)) {
      const missing = fetchResult?.code === 128 && completeGitOutput({ ...fetchResult, code: 0 }) && isMissingRemoteRefError(commandOutput(fetchResult));
      return { ...unavailable, remoteExists: missing ? false : null, fetchError: outputOf(fetchResult) || 'Incomplete remote fetch' };
    }
    const localSha = gitObjectId(await $(probe(tempDir))`git rev-parse HEAD`, 'local branch');
    const remoteSha = gitObjectId(await $(probe(tempDir))`git rev-parse refs/remotes/origin/${branchName}`, 'remote branch');
    const comparison = await compareHeads($, tempDir, localSha, remoteSha);
    return { remoteExists: true, ...comparison, localSha, remoteSha, fetchError: null };
  } catch {
    return { ...unavailable, fetchError: 'Could not verify the local and remote branch history' };
  }
}

export async function synchronizeExistingIssueBranchBeforeAutoPrCreation({ tempDir, branchName, isContinueMode, prNumber, log, formatAligned, $ }) {
  if (!(isContinueMode && !prNumber)) {
    return null;
  }

  await log(formatAligned('🔎', 'Existing branch sync:', branchName));
  const divergence = await getRemoteBranchDivergenceSnapshot({ $, tempDir, branchName });
  if (!divergence.remoteExists) {
    await log(`   ⚠️ Could not inspect origin/${branchName}: ${divergence.fetchError || 'unknown error'}`, { level: 'warning' });
    if (divergence.remoteExists === null) throw new Error('Cannot verify existing issue branch before PR creation');
    return divergence;
  }

  await log(`   Branch state before PR bootstrap commit: ${divergence.ahead} commit(s) ahead, ${divergence.behind} commit(s) behind origin/${branchName}`);

  if (divergence.behind > 0 && divergence.ahead === 0) {
    await log(`   Fast-forwarding ${branchName} to origin/${branchName} before creating the PR bootstrap commit...`);
    const current = await $(probe(tempDir))`git branch --show-current`;
    if (!completeGitOutput(current) || current.stdout.toString().trim() !== branchName) throw new Error('Cannot verify local branch before fast-forward');
    const mergeResult = await $(probe(tempDir))`git merge --ff-only ${divergence.remoteSha}`;
    if (!completeGitOutput(mergeResult)) {
      await log(`   ⚠️ Fast-forward failed: ${outputOf(mergeResult) || 'unknown error'}`, {
        level: 'warning',
      });
      throw new Error('Existing issue branch could not be fast-forwarded before PR creation');
    }
    const after = await getRemoteBranchDivergenceSnapshot({ $, tempDir, branchName });
    if (!shouldTreatPushRejectionAsRemoteSynchronized(after) || after.localSha !== divergence.remoteSha) throw new Error('Cannot verify fast-forward before PR creation');
    await log(`   ✅ Branch fast-forwarded to origin/${branchName}`);
    return after;
  }

  if (divergence.behind > 0 && divergence.ahead > 0) {
    for (const line of buildPushRejectionExplanation({
      branchName,
      isContinueMode,
      prNumber,
      divergence,
    })) {
      await log(line);
    }
    throw new Error('Existing issue branch has diverged before PR creation; manual resolution required');
  }

  return divergence;
}
