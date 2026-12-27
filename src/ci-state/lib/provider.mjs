// A check run belongs to a GitHub App. Only Actions owns Actions approvals.
export function checkIdentity(check, sha) {
  return { provider: check.app?.slug ?? null, title: check.output?.title ?? null, sha: check.head_sha ?? sha, detailsUrl: check.details_url ?? null };
}

export const providerOf = check => check?.provider || check?.app?.slug;
export const isCodacy = check => /^codacy(?:-production)?$/i.test(providerOf(check) || '');
export const matchesHead = (item, sha) => !sha || !(item?.sha || item?.head_sha || item?.headSha) || (item.sha || item.head_sha || item.headSha) === sha;

export function codacyFeedback({ owner, repo, prNumber }) {
  if (!owner || !repo || !Number.isSafeInteger(Number(prNumber)) || Number(prNumber) < 1) return ['Open the Codacy check details on the current pull request and read the current findings.'];
  return [`Read the [Codacy findings for this PR](https://app.codacy.com/api/v3/analysis/organizations/gh/${encodeURIComponent(owner)}/repositories/${encodeURIComponent(repo)}/pull-requests/${prNumber}/issues).`];
}

// A response for a different head cannot establish either success or failure.
// Keep an incomplete inventory out of the "no checks registered" path as well.
export function checksForHead(pages, sha) {
  if (!sha || !Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page?.check_runs))) throw new Error('Missing GitHub check-run inventory');
  const checks = pages.flatMap(page => page.check_runs);
  if (pages.some(page => page.total_count > checks.length)) throw new Error('Incomplete GitHub check-run inventory');
  if (checks.some(check => !check || !matchesHead(check, sha))) throw new Error('GitHub check runs do not match the evaluated head');
  return checks;
}

// CLEAN can reconcile an old Actions rerun (#2031). It says nothing about
// an external quality gate that is not required by branch protection.
export function hasExternalFailure(ci) {
  return [...(ci.failedChecks || []), ...(ci.checks || [])].some(check => {
    const provider = providerOf(check);
    return (provider || check.type === 'check_run') && provider !== 'github-actions' && (check.status === 'action_required' || ['action_required', 'failure', 'timed_out', 'startup_failure'].includes(check.conclusion));
  });
}
