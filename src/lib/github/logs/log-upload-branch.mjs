import { remoteRepositoryPath } from '../../git-hosting/push-repository.mjs';
import { parseIssueBranchName } from '../issue-branch.mjs';
import { currentHost, pullUrlFor, repositoryUrl as hostingRepositoryUrl } from '../../git-hosting/context.mjs';
import { collectAndCommitDevelopmentLogArtifacts } from './development-log.mjs';
import { wrapDollarWithGhRetry } from '../rate-limit.mjs';

/** Preserve an attachment on the existing PR branch when Gists are unavailable. */
export async function publishLogToPullRequestBranch({ logFile, repositoryPath, owner, repo, prNumber, $, log, sessionId = null }) {
  const failed = reason => ({ success: false, failureReason: reason });
  if (!/^[1-9]\d*$/.test(prNumber) || !Number.isSafeInteger(Number(prNumber))) return failed('Invalid pull request number');
  const safeDollar = wrapDollarWithGhRetry($);
  const command = safeDollar({ cwd: repositoryPath, mirror: false, capture: true });
  const view = await command`gh pr view ${String(prNumber)} --repo ${`${owner}/${repo}`} --json number,url,headRefName,baseRefName,headRepository,headRepositoryOwner`;
  if (view.code !== 0) return failed('Could not verify the pull request branch');
  let pr;
  try {
    pr = JSON.parse(view.stdout.toString());
  } catch {
    return failed('Incomplete pull request metadata');
  }
  if (pr?.number !== Number(prNumber) || pr.error || pr.errors || typeof pr.url !== 'string' || pr.url.toLowerCase() !== pullUrlFor(owner, repo, prNumber).toLowerCase()) return failed('Could not verify the requested pull request');
  const headRepository = `${pr.headRepositoryOwner?.login}/${pr.headRepository?.name}`;
  const branch = pr.headRefName;
  if (typeof branch !== 'string' || !branch || typeof pr.baseRefName !== 'string' || !pr.baseRefName || branch === pr.baseRefName || ['main', 'master'].includes(branch) || !pr.headRepositoryOwner?.login || !pr.headRepository?.name) return failed('Missing or unsafe pull request head');
  const local = await command`git branch --show-current`;
  if (local.code !== 0 || local.stdout.toString().trim() !== branch) return failed('Checkout does not match the pull request head');
  // Git pushes to every push URL. The collector verifies the published ref
  // through the fetch URL. Require both operations to address the PR source.
  const matches = result => result.code === 0 && remoteRepositoryPath(result.stdout?.toString() || '')?.toLowerCase() === headRepository.toLowerCase();
  if (!matches(await command`git remote get-url --push --all origin`) || !matches(await command`git remote get-url origin`)) return failed('Origin does not match the pull request head repository');

  await log?.('  🧾 Preserving the complete sanitized log on the pull request branch');
  const artifacts = await collectAndCommitDevelopmentLogArtifacts({
    enabled: true,
    attachment: true,
    repositoryPath,
    logFile,
    issueNumber: parseIssueBranchName(branch)?.issueNumber || null,
    prNumber,
    branchName: branch,
    sessionId,
    $: safeDollar,
    log,
  });
  if (artifacts.skipped === 'ignored') return failed('Repository ignore policy excludes the attachment. Keep the workspace and verify private retrieval before cleanup.');
  if (artifacts.pushed && !artifacts.copiedLogRelativePath) return failed('Only metadata was published. Check the omission record and verify private retrieval before cleanup.');
  if (!artifacts.pushed) return failed('Could not push the log attachment to the pull request branch');
  // The worktree may have advanced since remote verification.
  const sha = artifacts.commitSha;
  if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(sha)) return failed('Could not resolve the published log commit');
  const file = artifacts.copiedLogRelativePath.split('/').map(encodeURIComponent).join('/');
  const segment = { github: 'blob', gitlab: '-/blob', bitbucket: 'src' }[currentHost().name];
  const url = `${hostingRepositoryUrl(headRepository)}/${segment}/${sha}/${file}`;
  return { success: true, type: 'repository', url, rawUrl: url, chunks: 1 };
}
