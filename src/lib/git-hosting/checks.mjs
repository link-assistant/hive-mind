// Expose the common workflow run fields consumed by /merge, /fix and
// solve's CI wait loop. An inaccessible pipeline must propagate as an error.
import { web } from './records.mjs';
const encode = encodeURIComponent;
function validId(id, bb) {
  if (typeof id !== 'string' && typeof id !== 'number') return false;
  if (/^[1-9]\d*$/.test(id)) return Number.isSafeInteger(Number(id));
  return bb && /^\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}$/i.test(id);
}

export function completeResponse(row) {
  return row && typeof row === 'object' && row.error == null && (row.errors == null || (Array.isArray(row.errors) && !row.errors.length)) && !row.truncated;
}

function requirePipeline(row) {
  if (!completeResponse(row)) throw new Error('Incomplete pipeline response');
}

function checkRun(p, data, id) {
  requirePipeline(data);
  const actual = p.bb && /^\d+$/.test(id) ? data.build_number : p.bb ? data.uuid : data.id;
  if (String(actual) !== String(id)) throw new Error('Unexpected pipeline identity');
  return data;
}

export function workflowRun(data) {
  requirePipeline(data);
  const sha = data.sha || data.target?.commit?.hash;
  const branch = data.ref || data.target?.ref_name || data.target?.source;
  const status = (data.status || data.state?.result?.name || data.state?.name || '').toLowerCase();
  const conclusion = { success: 'success', successful: 'success', failed: 'failure', error: 'failure', stopped: 'cancelled', canceled: 'cancelled', cancelled: 'cancelled', skipped: 'skipped', expired: 'timed_out' }[status] || null;
  const id = data.id ?? data.uuid ?? data.build_number;
  const url = web(data);
  const name = data.name || data.target?.selector?.pattern || 'Pipeline';
  return { id, databaseId: id, name, workflowName: name, workflow_id: 'pipelines', html_url: url, url, head_sha: sha, headSha: sha, head_branch: branch, headBranch: branch, status: conclusion ? 'completed' : status === 'running' || status === 'in_progress' || status === 'inprogress' ? 'in_progress' : ['created', 'queued', 'pending', 'preparing', 'waiting_for_resource', 'scheduled', 'manual', 'paused'].includes(status) ? 'queued' : 'unknown', conclusion, created_at: data.created_at || data.created_on, createdAt: data.created_at || data.created_on, updated_at: data.updated_at || data.completed_on };
}
export async function runs(provider, target, { sha, branch, limit } = {}) {
  const base = provider.path(target);
  const params = new globalThis.URLSearchParams();
  if (sha) params.set(provider.bb ? 'target.commit.hash' : provider.gl ? 'sha' : 'head_sha', sha);
  if (branch) params.set(provider.bb ? 'target.ref_name' : provider.gl ? 'ref' : 'branch', branch);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('Invalid run limit');
  let result;
  if (provider.name === 'github') {
    const items = await provider.client.list(`${base}/actions/runs?${params}`, { limit, key: 'workflow_runs' });
    items.forEach(requirePipeline);
    result = items.map(row => ({ ...row, databaseId: row.id, workflowName: row.name, headSha: row.head_sha, headBranch: row.head_branch, url: row.html_url, createdAt: row.created_at, updatedAt: row.updated_at }));
  } else {
    const data = await provider.client.list(`${base}/pipelines?${params}`, { limit });
    result = data.map(workflowRun);
  }
  if (new Set(result.map(run => String(run.id))).size !== result.length || result.some(run => !validId(run.id, provider.bb) || !run.head_sha || (sha && run.head_sha !== sha) || (branch && run.head_branch !== branch))) throw new Error('Unexpected pipeline identity');
  return result;
}
export async function mergeability(provider, target) {
  const values = await provider.client.list(provider.route(target) + '/mergeability/checks');
  const gitChecks = values.filter(row => row.type === 'git_mergeability_check');
  const [git] = gitChecks;
  if (gitChecks.some(row => row.reason === 'conflicts')) return { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
  if (values.some(row => row.blocking)) return { mergeable: 'UNKNOWN', mergeStateStatus: 'BLOCKED' };
  if (gitChecks.length !== 1 || git.status !== 'PASSED' || values.some(row => (row.required !== undefined && typeof row.required !== 'boolean') || (row.blocking !== undefined && typeof row.blocking !== 'boolean') || (row.required && row.status !== 'PASSED'))) return { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' };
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
    const id = run.id ?? entry.key;
    const actual = run.head_sha ?? entry.commit?.hash;
    if (!name?.trim() || !id || (actual != null && actual !== sha) || (provider.gl && !/^[1-9]\d*$/.test(id))) throw new Error('Invalid commit status identity');
    return { ...run, id, app: { slug: provider.name }, head_sha: run.head_sha || entry.commit?.hash || sha, name, context: name, target_url: entry.target_url || entry.url, state: run.conclusion ?? (run.status === 'unknown' ? 'unknown' : 'pending') };
  });
}

function checkJobs(p, jobs, id) {
  const seen = new Set();
  for (const job of jobs) {
    const nativeId = p.bb ? job.uuid : job.id;
    const pipelineId = p.bb ? (/^\d+$/.test(id) ? job.pipeline?.build_number : job.pipeline?.uuid) : job.pipeline?.id;
    if (!validId(nativeId, p.bb) || seen.has(String(nativeId)) || (p.bb && job.id != null && job.id !== nativeId) || [job.run_id, pipelineId].some(value => value != null && String(value) !== String(id))) throw new Error('Invalid pipeline job identity');
    seen.add(String(nativeId));
  }
}

// Read one job at a time. Avoid fetching successful jobs for --log-failed.
export async function viewRun(p, target, id, options) {
  if (!validId(id, p.bb)) throw new Error('Invalid run ID');
  const root = p.path(target);
  const github = p.name === 'github';
  const path = root + (github ? '/actions/runs/' : '/pipelines/') + encode(id);
  const logs = options.log || options['log-failed'];
  const jobs = await p.client.list(path + (p.bb ? '/steps' : '/jobs'), github ? { key: 'jobs' } : {});
  checkJobs(p, jobs, id);
  if (!logs) {
    const run = checkRun(p, await p.client.request(path), id);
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

// Both cloud providers expose a pipeline definition for the project. Its
// identity is stable across changes to the name or selector of a single run.
export async function pipelineWorkflows(p, target, ref) {
  let path = 'bitbucket-pipelines.yml';
  if (p.bb) {
    const config = await p.client.request(p.path(target) + '/pipelines_config');
    if (typeof config.enabled !== 'boolean') throw new Error('Bitbucket pipeline configuration unavailable');
    if (!config.enabled) return [];
  } else {
    const repo = await p.getRepository(target);
    if (repo.builds_access_level === 'disabled' || repo.jobs_enabled === false) return [];
    path = repo.ci_config_path || '.gitlab-ci.yml';
    // GitLab also supports remote configurations and Auto DevOps projects
    // without a local configuration file.
    if (!repo.auto_devops_enabled && !path.includes('@') && !/^https?:\/\//i.test(path) && !(await p.fileExistsInBranch({ ...target, path, branch: ref || repo.default_branch }))) return [];
  }
  return [{ id: 'pipelines', name: p.client.host.displayName + ' CI', state: 'active', path }];
}

// A new Bitbucket pipeline must run on the original commit, even if the
// source branch has advanced. Only send fields accepted by the trigger API.
function retryTarget(input) {
  if (!input?.commit?.hash) throw new Error('Cannot retry a Bitbucket pipeline without its commit');
  const target = { type: input.type, commit: { hash: input.commit.hash } };
  if (input.selector) target.selector = { type: input.selector.type, pattern: input.selector.pattern };
  if (input.type === 'pipeline_pullrequest_target') {
    if (!input.source || !input.destination || !input.destination_commit?.hash || !input.pullrequest?.id) throw new Error('Incomplete Bitbucket pull request pipeline target');
    Object.assign(target, { source: input.source, destination: input.destination, destination_commit: { hash: input.destination_commit.hash }, pullrequest: { id: input.pullrequest.id } });
  } else if (input.type === 'pipeline_ref_target' && input.ref_type && input.ref_name) {
    Object.assign(target, { ref_type: input.ref_type, ref_name: input.ref_name });
  } else if (input.type !== 'pipeline_commit_target') throw new Error('Unknown Bitbucket pipeline target');
  return target;
}

export async function pipelineRequest(p, target, tail, query, method) {
  const [, kind, id, operation] = tail;
  const root = p.path(target) + '/pipelines';
  if (kind === 'runs' && id && tail.length <= 4) {
    if (!validId(id, p.bb)) throw new Error('Invalid pipeline ID');
    const path = root + '/' + encode(id);
    if (method === 'POST') {
      if (operation === 'cancel' || operation === 'force-cancel') return p.client.request(path + (p.gl ? '/cancel' : '/stopPipeline'), { method });
      if (operation === 'rerun' || operation === 'rerun-failed-jobs') {
        if (p.gl) return p.client.request(path + '/retry', { method });
        if (operation === 'rerun-failed-jobs') throw new Error('Bitbucket cannot retry only failed jobs through its public API');
        const original = checkRun(p, await p.client.request(path), id);
        return p.client.request(root, { method, body: { target: retryTarget(original.target) } });
      }
    }
    if (method === 'GET' && !operation) return workflowRun(checkRun(p, await p.client.request(path), id));
    if (method === 'GET' && operation === 'jobs') {
      const list = await p.client.list(path + (p.gl ? '/jobs' : '/steps'));
      checkJobs(p, list, id);
      return { total_count: list.length, jobs: list.map(workflowRun) };
    }
  }
  if (method === 'GET' && kind === 'workflows' && tail.length === 2) {
    const workflows = await pipelineWorkflows(p, target);
    return { total_count: workflows.length, workflows };
  }
  if (method === 'GET' && ((kind === 'runs' && tail.length === 2) || (kind === 'workflows' && id === 'pipelines' && operation === 'runs' && tail.length === 4))) {
    const size = Number(query.get('per_page') ?? 100);
    const page = Number(query.get('page') ?? 1);
    if (!Number.isSafeInteger(size) || size < 1 || size > 100 || !Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(page * size)) throw new Error('Invalid pipeline pagination');
    const start = (page - 1) * size;
    const limit = kind === 'workflows' ? start + size : undefined;
    const list = await runs(p, target, { sha: query.get('head_sha'), branch: query.get('branch'), limit });
    const items = list.filter(row => !query.has('status') || row.status === query.get('status') || row.conclusion === query.get('status'));
    return { total_count: items.length, workflow_runs: items.slice(start, limit) };
  }
  throw new Error('Unsupported pipeline operation');
}
