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
