import { isPrepareOnly } from '../../formal-ai/index.mjs';

// Deliberately separate from the automatic merge loop and its retries. Never
// let an issue search, a fork branch name or a repository queue pick the PR.
export async function attemptUnsafeMerge({ target, argv, githubLib, $, log }) {
  const { owner, repo, number: prNumber } = target;
  if (argv.unsafeForcedAutoMerge !== true || !target.isValid || !target.isPrUrl || target.recovered) return { code: 1, message: '--unsafe-forced-auto-merge requires an explicit pull request URL.' };
  if (isPrepareOnly(argv)) return { code: 0, message: `Preview only. Would attempt an unsafe admin merge of ${owner}/${repo}#${prNumber}.` };

  const read = async jsonFields => {
    const result = await githubLib.ghPrView({ owner, repo, prNumber, jsonFields });
    return result.code === 0 ? result.data : null;
  };
  const pr = await read('state,baseRefName,headRefOid');
  if (pr?.state !== 'OPEN' || !/^[a-f0-9]{40}$/i.test(pr.headRefOid || '')) return { code: 1, message: 'Cannot verify an open PR and its head commit.' };
  if (argv.baseBranch && argv.baseBranch !== pr.baseRefName) return { code: 1, message: 'The PR target does not match --base-branch.' };

  await log(`⚠️ --unsafe-forced-auto-merge: attempting an admin merge of ${owner}/${repo}#${prNumber} at ${pr.headRefOid} into ${pr.baseRefName} without solver review, security or CI checks.`, { level: 'warning' });
  const merge = await $({ signal: AbortSignal.timeout(60_000) })`gh pr merge ${prNumber} --repo ${owner}/${repo} --admin --merge --match-head-commit ${pr.headRefOid}`;
  if (merge.code !== 0) return { code: 1, message: 'GitHub rejected the unsafe merge attempt. Review permissions, conflicts and repository rules manually.' };
  const after = await read('state,headRefOid');
  if (after?.state !== 'MERGED' || after.headRefOid !== pr.headRefOid) return { code: 1, message: 'Could not confirm the requested head was merged. Inspect the PR manually.' };
  return { code: 0, message: 'Unsafe merge confirmed. Check the merged branch for security problems and repair any CI/CD failures immediately.' };
}
