import { attachChild, hierarchy } from './hierarchy.mjs';
// Compatibility layer for REST-shaped requests made by the existing solver.
// Preserve the distinction between issue discussions, PR conversations and
// inline reviews. Never infer the type by trying the same ID in both trackers.
import { comment, repository, restEntity, user } from './records.mjs';
import { pipelineRequest, statuses } from './checks.mjs';
import { validPath } from './hosts.mjs';
import { pullRequestClosesIssue } from '../github/linking.mjs';
const encode = encodeURIComponent;

export function project(fullName) {
  if (!validPath(fullName) || !fullName.includes('/')) throw new Error('Expected a repository path');
  const parts = fullName.split('/');
  const repo = parts.pop();
  return { owner: parts.join('/'), repo };
}
const resource = /^(?:branches|git|commits|compare|pulls|issues|labels|collaborators|forks|contents|actions|languages|releases|topics|contributors|statuses|events|merge-upstream|tags)$/;
function splitPath(path, defaultRepo) {
  const parts = path.slice(6).split('/');
  // A GitLab subgroup, or even the project itself, can be named "issues".
  const end = defaultRepo && (path === `repos/${defaultRepo}` || path.startsWith(`repos/${defaultRepo}/`)) ? defaultRepo.split('/').length : parts.findIndex((part, i) => i >= 2 && resource.test(part));
  const fullName = parts.splice(0, end === -1 ? parts.length : end).join('/');
  return { target: project(fullName), tail: parts.map(decodeURIComponent) };
}
async function compare(p, target, refs) {
  const [from, to] = refs.split('...');
  if (!from || !to) throw new Error('Expected base...head');
  function source(arg) {
    const [branch, path] = arg.split(':').reverse();
    const repo = !path ? target : path.includes('/') ? project(path) : { ...target, owner: path };
    return { branch, repo, root: p.path(repo) };
  }
  const left = source(from),
    right = source(to);
  if (p.bb && left.root !== right.root) {
    // Branch names are scoped to a repository. Use commit hashes when
    // either side refers to a different fork, including renamed forks.
    for (const entry of [left, right]) {
      const row = await p.getBranch({ ...entry.repo, branch: entry.branch });
      entry.branch = row.commit.sha;
      if (!entry.branch) throw new Error('Missing comparison commit');
    }
  }
  async function changes(base, head) {
    if (p.bb) return p.client.list(`${head.root}/commits?include=${encode(head.branch)}&exclude=${encode(base.branch)}`);
    const upstream = head.root !== base.root ? '&from_project_id=' + (await p.getRepository(base.repo)).id : '';
    const result = await p.client.request(`${head.root}/repository/compare?from=${encode(base.branch)}&to=${encode(head.branch)}${upstream}`);
    if (result.compare_timeout) throw new Error('GitLab comparison timed out');
    return result.commits;
  }
  const commits = await changes(left, right);
  const behind = await changes(right, left);
  return { ahead_by: commits.length, behind_by: behind.length, total_commits: commits.length, commits: commits.map(c => ({ ...c, sha: c.id || c.hash })), status: commits.length ? (behind.length ? 'diverged' : 'ahead') : behind.length ? 'behind' : 'identical' };
}
export async function reviews(p, target) {
  const route = p.route(target);
  if (p.gl) {
    const approvals = await p.client.request(`${route}/approvals`);
    return approvals.approved_by.map(({ user: author }) => ({ user: user(author), author: user(author), state: 'APPROVED' }));
  }
  if (p.bb) return (await p.getPullRequest(target)).participants.filter(row => row.approved || row.state === 'changes_requested').map(row => ({ ...row, user: user(row.user), author: user(row.user), submitted_at: row.participated_on, state: row.approved ? 'APPROVED' : 'CHANGES_REQUESTED' }));
  return p.client.list(`${route}/reviews`);
}
export async function pullFiles(p, target) {
  const path = p.route(target);
  if (!p.bb && !p.gl) return p.client.list(path + '/files');
  const files = await p.client.list(path + (p.gl ? '/diffs' : '/diffstat'));
  return files.map(row => ({ ...row, filename: row.new_path || row.new?.path || row.old?.path, previous_filename: row.old_path || row.old?.path, patch: row.diff, additions: row.lines_added, deletions: row.lines_removed }));
}
async function entityRequest(p, target, tail, query, method, body) {
  const [kind, id, action, detail] = tail;
  target = { ...target, type: kind === 'pulls' ? 'pull' : 'issue', number: id };
  if (tail.length === 1 && method === 'GET') {
    if (kind === 'issues' && query.get('sort') === 'created') {
      target.requireIssueReceipt = true;
      target.requireIssueBody = query.get('state') === 'all';
    }
    const rows = await p.listEntities({ ...target, state: query.get('state') || 'open', head: query.get('head'), label: query.get('labels') });
    if (query.get('direction') === 'asc') rows.sort((a, b) => a.number - b.number);
    return rows.map(restEntity);
  }
  const creating = tail.length === 1 && method === 'POST';
  if (!creating && (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) throw new Error('Expected a local issue or pull request number');
  const route = p.route(target);
  if (tail.length <= 2) {
    if (method === 'GET') return restEntity(await p.getEntity(target));
    if (['POST', 'PATCH', 'PUT'].includes(method)) {
      const update = { ...target, title: body.title, body: body.body, state: body.state, labels: body.labels, base: body.base, head: body.head, draft: body.draft };
      return restEntity(await (kind === 'pulls' ? p.savePull(update) : p.saveIssue(update)));
    }
  }
  if (action === 'comments' || action === 'conversation') {
    if (tail.length > 4 || (detail !== undefined && !/^[1-9]\d*$/.test(detail))) throw new Error('Invalid comment path');
    if (method === 'GET') {
      if (detail) {
        const row = await p.client.request(p.commentsRoute(target) + '/' + detail);
        if (String(row?.id) !== detail || row.deleted || row.system || row.errors || row.error) throw new Error('Cannot verify comment identity');
        return comment(row, { ...target, provider: p.name });
      }
      const rows = await p.comments(target);
      if (kind === 'issues') return rows;
      return rows.filter(row => Boolean(row.position || row.inline) === (action === 'comments'));
    }
    if (method === 'DELETE' && detail) return p.client.request(`${p.commentsRoute(target)}/${encode(detail)}`, { method });
    if ((detail ? !['PATCH', 'PUT'].includes(method) : method !== 'POST') || typeof body.body !== 'string') throw new Error('Unsupported comment operation');
    if (method === 'POST' && kind === 'pulls' && action === 'comments' && body.path) {
      const line = Number(body.line);
      if (!Number.isSafeInteger(line) || line < 1) throw new Error('Review line required');
      const pr = await p.getPullRequest(target);
      if (body.commit_id && body.commit_id !== pr.headRefOid) throw new Error('Pull request head changed');
      if (p.bb) return p.client.request(route + '/comments', { method, body: { content: { raw: body.body }, inline: { path: body.path, to: line } } });
      const refs = pr.diff_refs ?? {};
      if (!refs.head_sha || !refs.start_sha || !refs.base_sha) throw new Error('Merge request diff is not ready');
      return p.client.request(route + '/discussions', { method, body: { body: body.body, position: { position_type: 'text', base_sha: refs.base_sha, head_sha: refs.head_sha, start_sha: refs.start_sha, old_path: body.old_path || body.path, new_path: body.path, new_line: line } } });
    }
    return p.addComment({ ...target, body: body.body, commentId: detail });
  }
  if (kind === 'pulls' && action === 'threads' && method === 'PUT' && body.resolved === true && /^[a-zA-Z0-9_-]+$/.test(detail || '')) {
    if (p.gl) return p.client.request(route + '/discussions/' + detail, { method, body: { resolved: true } });
    return p.client.request(route + '/comments/' + detail + '/resolve', { method: 'POST' });
  }
  if (action === 'reviews') return reviews(p, target);
  if (action === 'files') return pullFiles(p, target);
  if (action === 'commits') {
    const rows = await p.client.list(route + '/commits');
    return rows.reverse().map(row => ({ ...row, sha: row.id || row.hash, commit: { message: row.message, author: { date: row.authored_date || row.date }, committer: { date: row.committed_date || row.date } } }));
  }
  if (action === 'merge' && kind === 'pulls' && tail.length === 3) {
    // GET only checks whether a merge already happened. GitHub reserves the
    // mutation for PUT, even when the native backend performs it via POST.
    if (method === 'GET') {
      const pr = await p.getPullRequest(target);
      if (String(pr?.number) !== id || pr.state !== 'MERGED') throw new Error('Could not confirm the pull request is merged');
      return null;
    }
    if (method === 'PUT') return p.mergePullRequest({ ...target, method: body.merge_method, sha: body.sha });
  }
  if (action === 'labels') {
    const existing = await p.labels(target);
    if (method === 'GET') return existing;
    const labels = method === 'DELETE' ? existing.map(l => l.name).filter(name => name !== detail) : [...new Set([...existing.map(l => l.name), ...body.labels])];
    return p.setLabels(target, labels);
  }
  if (action === 'timeline') {
    const candidates = await p.listPullRequests({ ...target, state: 'all', requirePullLinks: true });
    return candidates.filter(pr => pullRequestClosesIssue(pr, id, target.owner, target.repo)).map(pr => ({ event: 'cross-referenced', source: { issue: { ...restEntity(pr), pull_request: { merged_at: pr.merged_at } } } }));
  }
  if (action === 'parent') return (await hierarchy(p, target)).parent;
  if (action === 'sub_issues') {
    if (method === 'GET') return (await hierarchy(p, target)).children;
    if (method === 'POST') return attachChild(p, target, body.sub_issue_id);
  }
  throw new Error(`Unsupported ${p.name} ${kind} operation: ${action}`);
}
export async function api(p, endpoint, { method = 'GET', body = {}, paginate, defaultRepo, fields } = {}) {
  endpoint = endpoint.replace(/^\//, '');
  if (p.name === 'github') {
    if (endpoint === 'graphql') {
      const { query, ...variables } = body;
      const params = { ...(body.variables ?? variables) };
      const request = () => p.client.request(endpoint, { method: 'POST', body: { query, variables: params } });
      if (!paginate) return request();
      const pages = [];
      const seen = new Set();
      for (;;) {
        const page = await request();
        pages.push(page);
        if (page.errors?.length) throw new Error('GitHub GraphQL pagination failed');
        const queue = [page.data];
        let next;
        for (const row of queue) {
          if (!row || typeof row !== 'object') continue;
          if (row.pageInfo?.hasNextPage) {
            next = row.pageInfo.endCursor;
            if (!next || seen.has(next)) throw new Error('Invalid GraphQL cursor');
            break;
          }
          queue.push(...Object.values(row));
        }
        if (!next) return pages;
        seen.add(next);
        params.endCursor = next;
      }
    }
    const combined = /\/commits\/([a-f\d]+)\/status(?:\?|$)/i.exec(endpoint);
    if (paginate && method === 'GET' && combined) {
      const sha = combined[1];
      const items = await p.client.list(endpoint, { key: 'statuses', verifyTotal: true, sha });
      return { sha, statuses: items, total_count: items.length };
    }
    if (paginate && method === 'GET' && !endpoint.includes('/actions/') && !endpoint.includes('check-runs') && !endpoint.includes('/compare/') && !endpoint.includes('/status?') && !endpoint.endsWith('/status')) return p.client.list(endpoint);
    if (paginate && method === 'GET' && /\/(?:runs|check-runs|jobs)\b/.test(endpoint)) {
      const key = endpoint.includes('check-runs') ? 'check_runs' : endpoint.includes('/jobs') ? 'jobs' : 'workflow_runs';
      const list = await p.client.list(endpoint, { key, verifyTotal: true });
      return { [key]: list, total_count: list.length };
    }
    return p.client.request(endpoint, { method, body: method === 'GET' ? undefined : body });
  }
  const { pathname, searchParams: query } = new URL(endpoint, 'https://api.invalid/');
  const path = pathname.slice(1);
  if (path === 'user') return p.getCurrentUser();
  if (path === 'rate_limit') {
    const rate = await p.getRateLimitStatus();
    return { rate, resources: { core: rate } };
  }
  if (path.startsWith('users/')) {
    const name = path.slice(6);
    if (!validPath(name)) throw new Error('Invalid account');
    if (p.bb) return { ...(await p.client.request('workspaces/' + encode(name))), login: name, type: 'Organization' };
    const people = await p.client.request('users?username=' + encode(name));
    if (people.length) return { ...user(people[0]), type: 'User' };
    return { ...(await p.client.request('groups/' + encode(name))), login: name, type: 'Organization' };
  }
  if (!path.startsWith('repos/')) throw new Error(`${p.name} does not implement this GitHub endpoint`);
  const { target, tail } = splitPath(path, defaultRepo);
  const root = p.path(target);
  const [kind, key, action] = tail;
  if (!kind && method === 'GET') {
    const data = await p.getRepository(target);
    if (p.bb && fields?.includes('permissions')) data.permissions = { push: await p.checkWritePermission(target.owner, target.repo) };
    return data;
  }
  if (kind === 'issues' || kind === 'pulls') return entityRequest(p, target, tail, query, method, body);
  if (kind === 'compare') return compare(p, target, tail.slice(1).join('/'));
  if (kind === 'branches' || (kind === 'git' && /^refs?$/.test(key))) {
    if (!key) return p.client.list(root + (p.gl ? '/repository/branches' : '/refs/branches'));
    const branch = tail.slice(kind === 'branches' ? 1 : 3).join('/');
    if (method === 'DELETE') return p.client.request(root + (p.gl ? '/repository/branches/' : '/refs/branches/') + encode(branch), { method });
    const result = await p.getBranch({ ...target, branch });
    return { ...result, object: { sha: result.commit.sha } };
  }
  if (kind === 'contents') {
    const file = tail.slice(1).join('/');
    if (method === 'GET') return p.getFile({ ...target, path: file, branch: query.get('ref') });
    if (method !== 'PUT') throw new Error('Unsupported contents operation');
    const branch = body.branch || (await p.getRepository(target)).default_branch || 'main';
    if (p.gl) return p.client.request(`${root}/repository/files/${encode(file)}`, { method: body.sha ? 'PUT' : 'POST', body: { branch, content: body.content, encoding: 'base64', commit_message: body.message } });
    const form = new globalThis.FormData();
    form.set('branch', branch);
    form.set('message', body.message);
    form.set('/' + file, new globalThis.Blob([Buffer.from(body.content, 'base64')]), file.split('/').at(-1));
    return p.client.request(root + '/src', { method: 'POST', form, raw: true });
  }
  if (kind === 'forks') return (await p.client.list(root + '/forks')).map(row => repository(row, row.path_with_namespace || row.full_name));
  if (kind === 'languages') {
    if (p.gl) return p.client.request(root + '/languages');
    const { language } = await p.getRepository(target);
    return language ? { [language]: 100 } : {};
  }
  if (kind === 'actions') return pipelineRequest(p, target, tail, query, method);
  if (kind === 'commits') {
    const normalize = data => ({ ...data, sha: data.id || data.hash, commit: { message: data.message, committer: { date: data.committed_date || data.date } } });
    if (!key) {
      const ref = query.get('sha');
      const path = p.gl ? 'repository/commits' + (ref ? '?ref_name=' + encode(ref) : '') : 'commits' + (ref ? '/' + encode(ref) : '');
      return (await p.client.list(root + '/' + path, { limit: paginate ? undefined : Number(query.get('per_page')) || 30 })).map(normalize);
    }
    if (!action) {
      const data = await p.client.request(`${root}/${p.gl ? 'repository/commits' : 'commit'}/${encode(key)}`);
      return normalize(data);
    }
    const items = await statuses(p, target, key);
    if (action === 'check-runs') return { total_count: items.length, check_runs: items };
    if (action === 'status') return { statuses: items, total_count: items.length, state: items.some(s => s.state === 'failure') ? 'failure' : items.length && items.every(s => s.state === 'success') ? 'success' : 'pending' };
    if (action === 'statuses') return items;
  }
  if (kind === 'labels' && p.gl && !key && method === 'GET' && paginate) return p.client.list(root + '/labels');
  if (kind === 'labels' && p.gl) return p.client.request(`${root}/labels${key ? '/' + encode(key) : ''}`, { method, body: method === 'GET' ? undefined : { ...body, color: '#' + body.color } });
  if (kind === 'collaborators') {
    const me = await p.getCurrentUser();
    if (me.login === key && (await p.checkWritePermission(target.owner, target.repo))) return { permission: 'write', user: me };
    throw new Error('Cannot confirm collaborator permission');
  }
  throw new Error(`Unsupported ${p.name} repository operation: ${kind}`);
}
