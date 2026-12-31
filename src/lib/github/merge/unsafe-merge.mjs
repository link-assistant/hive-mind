import { isPrepareOnly } from '../../formal-ai/index.mjs';

// Deliberately separate from the automatic merge loop and its retries. Never
// let an issue search, a fork branch name or a repository queue pick the PR.
export async function attemptUnsafeMerge({ target, argv, githubLib, $, log }) {
  const { owner, repo, number: prNumber } = target;
  if (argv.unsafeForcedAutoMerge !== true || !target.isValid || !target.isPrUrl || target.recovered) return { code: 1, message: '--unsafe-forced-auto-merge requires an explicit pull request URL.' };
  if (isPrepareOnly(argv)) return { code: 0, message: `Preview only. Would attempt an unsafe admin merge of ${owner}/${repo}#${prNumber}.` };

  const read = async () => {
    try {
      const { code, data } = await githubLib.ghPrView({ owner, repo, prNumber, jsonFields: 'number,state,baseRefName,headRefOid' });
      return code === 0 && data?.number === Number(prNumber) && !data.error && !data.errors ? data : null;
    } catch {
      return null;
    }
  };
  const pr = await read();
  if (pr?.state !== 'OPEN' || typeof pr.baseRefName !== 'string' || !pr.baseRefName.trim() || typeof pr.headRefOid !== 'string' || !/^[a-f0-9]{40}$/i.test(pr.headRefOid)) return { code: 1, message: 'Cannot verify an open PR, its base and its head commit.' };
  if (argv.baseBranch && argv.baseBranch !== pr.baseRefName) return { code: 1, message: 'The PR target does not match --base-branch.' };

  await log(`⚠️ --unsafe-forced-auto-merge: attempting an admin merge of ${owner}/${repo}#${prNumber} at ${pr.headRefOid} into ${pr.baseRefName} without solver review, security or CI checks.`, { level: 'warning' });
  let acknowledged = false;
  try {
    const merge = await $({ signal: AbortSignal.timeout(60_000) })`gh pr merge ${prNumber} --repo ${owner}/${repo} --admin --merge --match-head-commit ${pr.headRefOid}`;
    acknowledged = merge.code === 0;
  } catch {
    // An interrupted acknowledgement is not proof that GitHub rejected the write.
  }
  const after = await read();
  if (after?.state !== 'MERGED' || after.headRefOid !== pr.headRefOid || after.baseRefName !== pr.baseRefName) return { code: 1, message: 'Could not confirm the requested head was merged into the original base. Inspect the PR, permissions and repository rules manually.' };
  if (!acknowledged) return { code: 1, message: 'Observed the requested head merged into the original base, but this attempt was not acknowledged. Inspect the PR before retrying.' };
  return { code: 0, message: 'Unsafe merge confirmed. Check the merged branch for security problems and repair any CI/CD failures immediately.' };
}
