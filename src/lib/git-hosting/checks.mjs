// Expose the common workflow run fields consumed by /merge, /fix and
// solve's CI wait loop. An inaccessible pipeline must propagate as an error.
import { web } from './records.mjs';
const encode = encodeURIComponent;
export function workflowRun(data) {
  const sha = data.sha || data.target?.commit?.hash;
  const branch = data.ref || data.target?.ref_name;
  const status = (data.status || data.state?.result?.name || data.state?.name || '').toLowerCase();
  const conclusion = { success: 'success', successful: 'success', failed: 'failure', error: 'failure', stopped: 'cancelled', canceled: 'cancelled', cancelled: 'cancelled', skipped: 'skipped', expired: 'timed_out' }[status] || null;
  const id = data.id ?? data.uuid ?? data.build_number;
  const url = web(data);
  const name = data.name || data.target?.selector?.pattern || 'Pipeline';
  return { id, databaseId: id, name, workflowName: name, workflow_id: name, html_url: url, url, head_sha: sha, headSha: sha, head_branch: branch, headBranch: branch, status: conclusion ? 'completed' : status === 'running' || status === 'in_progress' || status === 'inprogress' ? 'in_progress' : 'queued', conclusion, created_at: data.created_at || data.created_on, createdAt: data.created_at || data.created_on, updated_at: data.updated_at || data.completed_on };
}
export async function runs(provider, target, { sha, branch, limit } = {}) {
  const base = provider.path(target);
  const params = new globalThis.URLSearchParams();
  if (sha) params.set(provider.bb ? 'target.commit.hash' : provider.gl ? 'sha' : 'head_sha', sha);
  if (branch) params.set(provider.bb ? 'target.ref_name' : provider.gl ? 'ref' : 'branch', branch);
  if (provider.name === 'github') {
    const items = await provider.client.list(`${base}/actions/runs?${params}`, { limit, key: 'workflow_runs' });
    return items.map(row => ({ ...row, databaseId: row.id, workflowName: row.name, headSha: row.head_sha, headBranch: row.head_branch, url: row.html_url, createdAt: row.created_at, updatedAt: row.updated_at }));
  }
  const data = await provider.client.list(`${base}/pipelines?${params}`, { limit });
  return data.map(workflowRun).filter(run => (!sha || run.head_sha === sha) && (!branch || run.head_branch === branch));
}
export async function mergeability(provider, target) {
  const { values } = await provider.client.request(provider.route(target) + '/mergeability/checks');
  const git = values.find(row => row.type === 'git_mergeability_check');
  if (git?.reason === 'conflicts') return { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
  if (values.some(row => row.blocking)) return { mergeable: 'UNKNOWN', mergeStateStatus: 'BLOCKED' };
  if (git?.status !== 'PASSED' || values.some(row => row.required && row.status !== 'PASSED')) return { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' };
  return { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
}
export async function statuses(provider, target, sha) {
  const base = provider.path(target);
  if (provider.name === 'github') return provider.client.list(`${base}/commits/${encode(sha)}/statuses`);
  const route = provider.gl ? `repository/commits/${encode(sha)}/statuses` : `commit/${encode(sha)}/statuses`;
  const data = await provider.client.list(`${base}/${route}`);
  return data.map(entry => {
    const name = entry.name || entry.key;
    const run = workflowRun({ ...entry, status: entry.status || entry.state });
    return { ...run, name, context: name, target_url: entry.target_url || entry.url, state: run.conclusion === 'success' ? 'success' : run.conclusion ? 'failure' : 'pending' };
  });
}

// Read one job at a time. Avoid fetching successful jobs for --log-failed.
export async function viewRun(p, target, id, options) {
  if (!/^(?:\d+|\{?[\da-f-]+\}?)$/i.test(id || '')) throw new Error('Invalid run ID');
  const root = p.path(target);
  const github = p.name === 'github';
  const path = root + (github ? '/actions/runs/' : '/pipelines/') + encode(id);
  const logs = options.log || options['log-failed'];
  const jobs = await p.client.list(path + (p.bb ? '/steps' : '/jobs'), github ? { key: 'jobs' } : {});
  if (!logs) {
    const run = await p.client.request(path);
    return github ? { ...run, jobs } : { ...workflowRun(run), jobs: jobs.map(workflowRun) };
  }
  const lines = [];
  for (const entry of jobs) {
    const job = github ? entry : workflowRun(entry);
    if (options['log-failed'] && !['failure', 'timed_out', 'cancelled'].includes(job.conclusion)) continue;
    const jobId = encode(job.id);
    const endpoint = p.gl ? root + '/jobs/' + jobId + '/trace' : p.bb ? path + '/steps/' + jobId + '/log' : root + '/actions/jobs/' + jobId + '/logs';
    const log = await p.client.request(endpoint, { raw: true });
    lines.push(job.name + ' (' + job.id + ')\n' + log);
  }
  return lines.join('\n');
}
