// A check run belongs to a GitHub App. Only Actions owns Actions approvals.
// GitHub may display this banner only in the UI. Never infer an outage
// from a label, the age of a job or text quoted in a build log.
export const runnerCapacityDiagnostic = message => typeof message === 'string' && /^Due to capacity constraints, jobs targeting [^\r\n]{1,180} runners? may experience longer queue times?\.?$/i.test(message.trim());

export function checkIdentity(check, sha) {
  const capacity = sha && check.head_sha === sha && check.app?.slug === 'github-actions' && !['success', 'neutral', 'skipped'].includes(check.conclusion) && [check.output?.title, check.output?.summary, check.output?.text].some(runnerCapacityDiagnostic);
  return { ...(capacity ? { runnerCapacity: true } : {}), provider: check.app?.slug ?? null, title: check.output?.title ?? null, sha: check.head_sha ?? sha, detailsUrl: check.details_url ?? null };
}

export const providerOf = check => check?.provider || check?.app?.slug;
export const isCodacy = check => /^codacy(?:-production)?$/i.test(providerOf(check) || '');
export const matchesHead = (item, sha) => !sha || (item?.sha || item?.head_sha || item?.headSha) === sha;

export function codacyFeedback({ owner, repo, prNumber }) {
  if (!owner || !repo || !Number.isSafeInteger(Number(prNumber)) || Number(prNumber) < 1) return ['Open the Codacy check details on the current pull request and read the current findings.'];
  return [`Read the [Codacy findings for this PR](https://app.codacy.com/api/v3/analysis/organizations/gh/${encodeURIComponent(owner)}/repositories/${encodeURIComponent(repo)}/pull-requests/${prNumber}/issues).`];
}

function inventory(pages, key, sha) {
  if (!sha || !Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page?.[key]) || page.truncated || page.message || page.error || (page.errors != null && (!Array.isArray(page.errors) || page.errors.length)))) throw new Error('Missing CI inventory: ' + key);
  const rows = pages.flatMap(page => page[key]);
  const ids = new Set(rows.map(row => String(row?.id)));
  if (ids.size !== rows.length || rows.some(row => !(Number.isSafeInteger(row?.id) && row.id > 0) && !(typeof row?.id === 'string' && row.id.trim())) || pages.some(page => page.total_count !== rows.length)) throw new Error('Incomplete CI inventory: ' + key);
  return rows;
}

export function workflowInventory(pages, repository) {
  const workflows = inventory(pages, 'workflows', repository);
  if (workflows.some(item => !item.name?.trim() || !item.path?.trim() || !['active', 'deleted', 'disabled_fork', 'disabled_inactivity', 'disabled_manually'].includes(item.state))) throw new Error('Unknown workflow identity or state');
  return workflows;
}

export function workflowRunsForRef(pages, { sha, branch, repository }) {
  const runs = inventory(pages, 'workflow_runs', sha || branch || repository);
  if (runs.some(run => !run.name?.trim() || !run.status || run.error || run.errors?.length || (sha && run.head_sha !== sha) || (branch && run.head_branch !== branch))) throw new Error('Missing workflow identity or mismatched revision');
  return runs;
}

export function checksForHead(pages, sha) {
  const checks = inventory(pages, 'check_runs', sha);
  if (checks.some(check => !check.name?.trim() || !check.app?.slug?.trim() || !check.status || check.head_sha !== sha)) throw new Error('Missing check identity or mismatched evaluated head');
  return checks;
}

export function statusesForHead(pages, sha) {
  const statuses = inventory(pages, 'statuses', sha);
  if (pages.some(page => page.sha !== sha) || statuses.some(row => !row.context?.trim() || !row.state || ((row.sha || row.head_sha || row.headSha) && !matchesHead(row, sha))) || new Set(statuses.map(row => row.context.toLowerCase())).size !== statuses.length) throw new Error('Invalid combined status inventory or evaluated head');
  return statuses.map(row => ({
    type: 'status',
    id: row.id,
    provider: row.context,
    name: row.context,
    title: row.description || null,
    completed_at: row.updated_at || row.created_at,
    sha,
    status: row.state === 'pending' ? 'in_progress' : 'completed',
    conclusion: row.state === 'pending' ? null : row.state,
    description: row.description || null,
    html_url: row.target_url || null,
    detailsUrl: row.target_url || null,
  }));
}

// CLEAN alone cannot supersede even an optional failing Actions job. Require
// a later successful execution of the same job, suite, provider and revision.
export function supersededFailures(ci, merge) {
  if (!ci?.sha || ci.sha !== merge?.headSha || ci.hasQueued || ci.hasPending || ci.hasApproval) return false;
  const checks = [...(ci.checks || []), ...(ci.failedChecks || []), ...(ci.cancelledChecks || [])];
  const failed = checks.filter(check => !['success', 'neutral', 'skipped'].includes(check.conclusion));
  return failed.length > 0 && failed.every(check => check.type === 'check_run' && providerOf(check) === 'github-actions' && check.sha === ci.sha && check.name && check.checkSuiteId && ['failure', 'timed_out', 'startup_failure', 'cancelled'].includes(check.conclusion) && checks.some(next => next.type === check.type && providerOf(next) === 'github-actions' && next.name === check.name && next.sha === ci.sha && next.checkSuiteId === check.checkSuiteId && next.conclusion === 'success' && next.id > check.id && Date.parse(next.startedAt) > Date.parse(check.startedAt)));
}
