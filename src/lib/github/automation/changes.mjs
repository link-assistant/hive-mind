import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
import { fetchJsonWithRetry } from '../../network/retry.mjs';

// Filters on the request do not establish the identity of the response.
const greenRuns = body => {
  if (body?.message || body?.errors || !Array.isArray(body?.workflow_runs) || !Number.isSafeInteger(body.total_count) || body.total_count < body.workflow_runs.length) return [];
  return body.workflow_runs.filter(run => Number.isSafeInteger(run?.id) && run.id > 0 && run.status === 'completed' && run.conclusion === 'success');
};
const greenPush = (run, branch) => Boolean(branch) && run.event === 'push' && run.head_branch === branch;

/**
 * Ask whether a previous PR head already has a successful run of *this*
 * workflow.
 *
 * Issue #2198. The incremental comparison below only looks at the newest push,
 * which is sound if the commits before it were tested. They frequently were
 * not: `release.yml` sets `cancel-in-progress: true` on every branch except
 * `main`, so pushing again while a run is in flight cancels it. Push a code
 * commit, push a docs commit before the first run finishes, and the surviving
 * run skips the code jobs -- the PR head goes green having never compiled the
 * code in it.
 *
 * Every uncertain answer -- no workflow context, no token, an unreachable or
 * unparseable API -- returns false, which widens the comparison to the full PR
 * diff. Running jobs that did not need to run costs runner minutes; skipping
 * jobs that did need to run costs the gate.
 *
 * @param {string} sha - The previous head
 * @param {string} [baseSha] - For PRs, the base that successful runs must have tested against
 * @returns {Promise<boolean>} True only when a successful run is recorded for it
 */
export async function previousHeadWasTested(sha, baseSha) {
  const repository = process.env.GITHUB_REPOSITORY;
  // `owner/repo/.github/workflows/release.yml@refs/pull/1/merge`
  const workflowRef = process.env.CI_CALLER_WORKFLOW_REF || process.env.GITHUB_WORKFLOW_REF;
  if (!repository || !workflowRef) {
    // Say which one is missing. The first version of this function returned
    // here silently, and the first CI run that took the branch was
    // indistinguishable from one that had asked the API and been told "no" --
    // a check whose failures look exactly like its successes is the shape of
    // defect this whole issue is about.
    const missing = [!repository && 'GITHUB_REPOSITORY', !workflowRef && 'GITHUB_WORKFLOW_REF'].filter(Boolean).join(' and ');
    console.log(`Not in a workflow run (${missing} unset); not checking whether ${sha} was tested`);
    return false;
  }

  const workflowFile = workflowRef.split('@')[0].split('/').pop();
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!token || !workflowFile) {
    const missing = [!token && 'a token', !workflowFile && `a workflow file name in "${workflowRef}"`].filter(Boolean).join(' and ');
    console.log(`Cannot check whether ${sha} was tested (missing ${missing}); widening the comparison`);
    return false;
  }

  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
  const actionsUrl = `${apiUrl}/repos/${repository}/actions`;
  const endpoint = `${actionsUrl}/workflows/${workflowFile}/runs?head_sha=${sha}&status=success&per_page=${baseSha ? 5 : 1}`;
  const options = {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
    },
    signal: AbortSignal.timeout(10_000),
  };

  try {
    const { response, data: body } = await fetchJsonWithRetry(endpoint, options);
    if (!response.ok) {
      console.log(`Run lookup for ${sha} answered HTTP ${response.status}; widening the comparison`);
      return false;
    }
    const count = Number(body?.total_count);
    // The endpoint, never the token. Without this line a zero count and an
    // unasked question read the same in the log, which cost a round of CI to
    // tell apart.
    console.log(`Successful runs of ${workflowFile} at ${sha}: ${count} (asked ${endpoint})`);
    const matching = greenRuns(body).filter(run => run.head_sha === sha);
    if (!baseSha) return process.env.GITHUB_EVENT_NAME === 'push' && matching.some(run => greenPush(run, process.env.GITHUB_REF_NAME));
    // The run's pull_requests field reflects the current PR, including refs
    // updated after testing. The detection step name is recorded at execution.
    const stepName = `Detect changes (base: ${baseSha})`;
    const candidates = matching.filter(run => run.event === 'pull_request').slice(0, 5);
    const results = await Promise.allSettled(
      candidates.map(async run => {
        const { response: jobsResponse, data } = await fetchJsonWithRetry(`${actionsUrl}/runs/${run.id}/jobs?filter=latest&per_page=100`, options);
        if (!jobsResponse.ok) return false;
        const { jobs } = data;
        return !data.message && !data.errors && Array.isArray(jobs) && jobs.some(job => job.run_id === run.id && job.head_sha === sha && job.conclusion === 'success' && job.steps?.some(step => step.name === stepName && step.conclusion === 'success'));
      })
    );
    if (results.some(result => result.status === 'rejected')) console.log('Failed to read one or more jobs for the previous PR head');
    return results.some(result => result.status === 'fulfilled' && result.value);
  } catch (error) {
    console.log(`Run lookup for ${sha} failed (${diagnoseFailure('Actions run lookup', error).message}); widening the comparison`);
    return false;
  }
}

/**
 * The newest head of `branch` with a successful push run of this workflow that
 * is an ancestor of `afterSha`, or null when none can be verified.
 *
 * Issue #4221. Two direct edits to main failed `lint` and `validate-docs`; the
 * merge pushed right after them compared only HEAD^..HEAD, so the language-sync
 * check never saw README.md and reported green while the translations were
 * still out of date. Diffing from the last green head instead keeps every
 * change that has not yet passed in the range.
 *
 * @param {string} afterSha - The pushed head
 * @param {Function} isUsable - Checks local availability and ancestry of a successful run
 * @returns {Promise<string|null>}
 */
export async function lastGreenPushAncestor(afterSha, isUsable) {
  const branch = process.env.GITHUB_REF_NAME;
  const workflowFile = (process.env.CI_CALLER_WORKFLOW_REF || process.env.GITHUB_WORKFLOW_REF || '').split('@')[0].split('/').pop();
  if (!branch || !workflowFile) {
    console.log(`Cannot look up the last green head (missing ${!branch ? 'GITHUB_REF_NAME' : 'a workflow file name'})`);
    return null;
  }
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
  const endpoint = `${apiUrl}/repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/${workflowFile}/runs?branch=${encodeURIComponent(branch)}&event=push&status=success&per_page=30`;
  try {
    const { response, data: body } = await fetchJsonWithRetry(endpoint, {
      signal: AbortSignal.timeout(10_000),
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${process.env.GITHUB_TOKEN || process.env.GH_TOKEN}`,
        'x-github-api-version': '2022-11-28',
      },
    });
    if (!response.ok) {
      console.log(`Last green head lookup answered HTTP ${response.status} (asked ${endpoint})`);
      return null;
    }
    for (const run of greenRuns(body).filter(run => greenPush(run, branch))) {
      const sha = run?.head_sha;
      if (sha !== afterSha && isUsable(sha, afterSha)) {
        console.log(`Last green ${branch} head with a successful ${workflowFile} push run: ${sha} (asked ${endpoint})`);
        return sha;
      }
    }
    console.log(`No successful ${workflowFile} push run on ${branch} is an ancestor of ${afterSha} (asked ${endpoint})`);
    return null;
  } catch (error) {
    console.log(`Last green head lookup failed (${diagnoseFailure('Actions run lookup', error).message})`);
    return null;
  }
}
