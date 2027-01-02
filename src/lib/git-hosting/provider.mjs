import { mergeVerifiedPull } from './merge.mjs';
import { retryFreshClone } from '../git/fresh-clone.mjs';
import { basename } from 'node:path';
import { readFile } from 'node:fs/promises';
import { isInstallationToken } from '../github/repositories/write-access.mjs';
import { Transport, credentials, execute } from './transport.mjs';
import { buildUrl, forkWorkspace, validPath } from './hosts.mjs';
import { parseUrl } from './urls.mjs';
import { comment, entity, repository, user, web } from './records.mjs';

const encode = encodeURIComponent;
const validId = id => ['string', 'number'].includes(typeof id) && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
export function projectPath(name, { owner, repo }) {
  if (!validPath(owner) || !validPath(repo) || repo.includes('/') || (name !== 'gitlab' && owner.includes('/'))) throw new TypeError('Invalid repository name');
  const fullName = `${owner}/${repo}`;
  if (name === 'gitlab') return `projects/${encode(fullName)}`;
  return `${name === 'github' ? 'repos' : 'repositories'}/${fullName}`;
}

export class GitHostingProvider {
  constructor(name, options = {}) {
    this.client = new Transport(name, options);
    this.name = name;
    this.gl = name === 'gitlab';
    this.bb = name === 'bitbucket';
    this.pulls = this.gl ? 'merge_requests' : this.bb ? 'pullrequests' : 'pulls';
  }
  getProviderInfo() {
    const h = this.client.host;
    return { ...h, hostnames: [h.hostname] };
  }
  parseUrl(url) {
    const parsed = parseUrl(url);
    return (parsed.provider || 'github') === this.name ? parsed : { valid: false, error: 'Wrong hosting provider' };
  }
  isProviderUrl(url) {
    return this.parseUrl(url).valid;
  }
  normalizeUrl(url) {
    const parsed = this.parseUrl(url);
    return parsed.valid ? parsed.normalized : null;
  }
  buildUrl(opts) {
    return buildUrl({ ...opts, provider: this.name });
  }
  path(target) {
    return projectPath(this.name, target);
  }
  route(target) {
    const type = target.type === 'pull' ? this.pulls : 'issues';
    if (target.number != null && !validId(target.number)) throw new TypeError('Invalid issue or pull request number');
    return `${this.path(target)}/${type}${target.number ? '/' + target.number : ''}`;
  }
  isRateLimitError(error) {
    return /rate limit|too many requests|HTTP 429/i.test(error?.message || String(error));
  }
  async isCliAvailable() {
    const { cliTool } = this.client.host;
    if (!cliTool) return false;
    try {
      await this.client.run(cliTool, ['--version']);
      return true;
    } catch {
      return false;
    }
  }
  async getCurrentUser() {
    return user(await this.client.request('user'));
  }
  async verifyAuth() {
    // An installation has repository permissions but no user profile.
    if (this.name === 'github' && isInstallationToken(credentials(this.name, this.client.env).token ?? '')) {
      const page = await this.client.request('installation/repositories?per_page=1');
      if (!Number.isSafeInteger(page?.total_count) || page.total_count < 0 || !Array.isArray(page.repositories) || page.repositories.length !== Math.min(page.total_count, 1)) throw new Error('Cannot verify GitHub installation access');
      return null;
    }
    const account = await this.getCurrentUser();
    if (typeof account?.login !== 'string' || !account.login.trim()) throw new Error('Missing authenticated account identity');
    return account;
  }
  async checkAuth() {
    try {
      return { authenticated: true, user: await this.verifyAuth() };
    } catch (error) {
      return { authenticated: false, error: error.message };
    }
  }
  async getRepository(target) {
    const fullName = `${target.owner}/${target.repo}`;
    return repository(await this.client.request(this.path(target)), fullName);
  }
  async checkWritePermission(owner, repo) {
    if (this.bb) {
      const fullName = `${owner}/${repo}`;
      this.path({ owner, repo });
      const perms = await this.client.list(`user/workspaces/${owner}/permissions/repositories?q=` + encode(`repository.full_name="${fullName}"`));
      return perms.some(row => row.repository?.full_name === fullName && ['write', 'admin'].includes(row.permission));
    }
    const data = await this.getRepository({ owner, repo });
    return data.permissions?.push ?? (this.gl ? false : null);
  }
  async isRepositoryArchived(target) {
    const data = await this.client.request(this.path(target));
    const name = this.gl ? data?.path_with_namespace : data?.full_name;
    if (data?.error || data?.errors || name !== target.owner + '/' + target.repo) throw new Error('Missing repository identity');
    // Bitbucket Cloud may omit archive metadata. Require an identified repository.
    if (this.bb && data.archived === undefined) return false;
    if (typeof data.archived !== 'boolean') throw new Error('Missing archive state');
    return data.archived;
  }
  async getBranch(target) {
    const name = encode(target.branch || target.branchName);
    const branch = await this.client.request(`${this.path(target)}/${this.gl ? 'repository/branches' : this.bb ? 'refs/branches' : 'branches'}/${name}`);
    return { ...branch, commit: { ...branch.commit, sha: branch.commit?.sha || branch.commit?.id || branch.target?.hash } };
  }
  async getFile(target) {
    const { path, fileName, branch, branchName } = target;
    const filename = path || fileName;
    const ref = encode(branch || branchName || (await this.getRepository(target)).default_branch);
    const file = filename.split('/').map(encode).join('/');
    const route = this.gl ? `repository/files/${encode(filename)}?ref=${ref}` : this.bb ? `src/${ref}/${file}` : `contents/${file}?ref=${ref}`;
    const data = await this.client.request(`${this.path(target)}/${route}`, { raw: this.bb });
    if (this.bb) return { content: Buffer.from(data).toString('base64'), encoding: 'base64', path: filename };
    return { ...data, sha: data.sha || data.blob_id };
  }
  async fileExistsInBranch(target) {
    try {
      await this.getFile(target);
      return true;
    } catch (error) {
      if (error.status === 404 || /HTTP 404/.test(error.message)) return false;
      throw error;
    }
  }
  async cloneRepository(target) {
    const url = this.buildUrl({ ...target, type: 'repo' }) + '.git';
    const destination = target.directory || target.targetDir || target.destination || target.repo;
    return retryFreshClone(destination, () => execute('git', ['clone', '--', url, destination], undefined, { timeout: 600000 }));
  }
  async forkRepository(target) {
    const { name } = target;
    const body = this.gl ? { name, path: name } : { name };
    const slug = this.bb && forkWorkspace(this.client.env);
    if (slug) body.workspace = { slug };
    const data = await this.client.request(`${this.path(target)}/${this.gl ? 'fork' : 'forks'}`, { method: 'POST', body });
    const fork = repository(data, data.full_name || data.path_with_namespace);
    fork.url ??= this.buildUrl({ owner: fork.owner.login, repo: fork.name });
    return fork;
  }
  // Bitbucket Cloud has no PR labels. Keep the label set on a single
  // account-owned comment. An arbitrary participant must never be able to
  // authorize /merge by posting the same text or choosing a component name.
  async accountLabels(target, names, account) {
    const { uuid } = account || (await this.getCurrentUser());
    if (!uuid) throw new Error('Bitbucket account identity required for labels');
    const prefix = 'Hive Mind labels: ';
    const note = (await this.comments(target)).filter(row => row.user?.uuid === uuid && row.body.startsWith(prefix)).sort((a, b) => b.id - a.id)[0];
    let current;
    try {
      current = note ? JSON.parse(note.body.slice(prefix.length)) : [];
    } catch {
      throw new Error('Invalid Bitbucket label comment');
    }
    if (!Array.isArray(current) || !current.every(name => typeof name === 'string')) throw new Error('Invalid Bitbucket label comment');
    if (names && JSON.stringify(names) !== JSON.stringify(current)) {
      const receipt = await this.addComment({ ...target, commentId: note?.id, body: prefix + JSON.stringify(names) });
      if (receipt.user?.uuid !== uuid) throw new Error('Cannot confirm Bitbucket label owner');
    }
    return (names || current).map(name => ({ name }));
  }
  async labels(target) {
    return this.bb ? this.accountLabels(target) : (await this.getEntity(target)).labels;
  }
  async setLabels(target, labels) {
    if (this.bb) return this.accountLabels(target, labels);
    const key = name => (this.gl ? name : name.toLowerCase());
    const wanted = new Set(labels.map(key));
    const matches = items => {
      if (items.length !== wanted.size) return false;
      const remaining = new Set(wanted);
      return items.every(item => remaining.delete(key(item.name)));
    };
    // GitHub also exposes pull requests through its issue label endpoint.
    const read = (data, type) => entity(data, { ...target, type, provider: this.name, requirePullReceipt: type === 'pull', requireIssueReceipt: type !== 'pull', requireLabels: true }).labels;
    const row = await this.client.request(this.route(target));
    const type = !this.gl && row?.pull_request ? 'pull' : target.type;
    const current = read(row, type);
    if (matches(current)) return current;
    const path = this.gl ? this.route(target) : this.route({ ...target, type: 'issue' }) + '/labels';
    const result = await this.client.request(path, { method: 'PUT', body: { labels: this.gl ? labels.join(',') : labels } });
    const saved = this.gl ? read(result, type) : result;
    if (!Array.isArray(saved) || !saved.every(item => typeof item?.name === 'string') || !matches(saved)) throw new Error('Cannot confirm the updated label set');
    return saved;
  }
  async getEntity(target) {
    const data = await this.client.request(this.route(target));
    if (this.gl && target.type === 'pull' && data.source_project_id && data.source_project_id !== data.target_project_id) data.sourceProject = await this.client.request(`projects/${data.source_project_id}`);
    return entity(data, { ...target, provider: this.name });
  }
  getIssue(target) {
    return this.getEntity({ ...target, type: 'issue' });
  }
  getPullRequest(target) {
    return this.getEntity({ ...target, type: 'pull' });
  }
  async listEntities(target) {
    const { state = 'open', head, label, labels, limit, type } = target;
    const requested = [label || labels || '']
      .flat()
      .flatMap(name => name.split(','))
      .filter(Boolean);
    const query = new globalThis.URLSearchParams();
    if (this.bb) {
      if (type === 'pull') {
        const states = state === 'all' ? ['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED'] : [state === 'closed' ? 'DECLINED' : state.toUpperCase()];
        for (const s of states) query.append('state', s);
      } else if (state !== 'all') query.set('q', `state ${state === 'closed' ? 'NOT ' : ''}IN ("new","open","on hold")`);
    } else {
      if (state !== 'all' || !this.gl) query.set('state', this.gl && state === 'open' ? 'opened' : state === 'merged' && !this.gl ? 'closed' : state);
      if (label || labels) query.set('labels', label || labels);
      if (head) query.set(this.gl ? 'source_branch' : 'head', this.gl ? head.split(':').at(-1) : head);
    }
    const url = `${this.route({ ...target, number: null })}?${query}`;
    const list = await this.client.list(url, { limit: head || requested.length || state === 'merged' ? undefined : limit });
    const results = [];
    const account = this.bb && requested.length ? await this.getCurrentUser() : null;
    for (const data of list) {
      // GitHub's repository issue list also returns PRs.
      if (type === 'issue' && data.pull_request) continue;
      if (this.gl && head?.includes(':') && data.source_project_id && data.source_project_id !== data.target_project_id) data.sourceProject = await this.client.request('projects/' + data.source_project_id);
      const row = entity(data, { ...target, provider: this.name });
      if (head?.includes(':') && this.name !== 'github') {
        const source = head.split(':')[0];
        if (source !== row.headRepositoryOwner?.login && source !== row.headRepository?.nameWithOwner) continue;
      }
      if (head && row.headRefName !== head.split(':').at(-1)) continue;
      if (state !== 'all' && row.state !== state.toUpperCase()) continue;
      if (account) {
        row.labels = await this.accountLabels({ ...target, number: row.number }, undefined, account);
        if (!requested.every(name => row.labels.some(item => item.name === name) || (name !== 'ready' && (row.component?.name === name || row.kind === name)))) continue;
      }
      results.push(row);
      if (results.length === limit) break;
    }
    return results;
  }
  listIssues(target) {
    return this.listEntities({ ...target, type: 'issue' });
  }
  listPullRequests(target) {
    return this.listEntities({ ...target, type: 'pull' });
  }
  async listProjects(owner) {
    if (!validPath(owner)) throw new Error('Invalid namespace');
    let data;
    if (this.gl) {
      try {
        data = await this.client.list(`groups/${encode(owner)}/projects?include_subgroups=true&with_shared=false`);
      } catch (error) {
        if (!/404/.test(error.message)) throw error;
        data = await this.client.list(`users/${encode(owner)}/projects`);
      }
    } else data = await this.client.list(this.bb ? `repositories/${owner}` : `users/${owner}/repos`);
    return data.map(row => repository(row, row.path_with_namespace || row.full_name));
  }
  async projectIssues({ owner, repo, projectOwner, number, status }) {
    if (!validPath(projectOwner) || !Number.isSafeInteger(number) || number < 1) throw new Error('Invalid project owner or number');
    if (this.gl) {
      const path = repo && owner === projectOwner ? this.path({ owner, repo }) : 'groups/' + encode(projectOwner);
      const board = await this.client.request(path + '/boards/' + number);
      const column = board.lists.find(list => list.label?.name === status);
      if (!column) throw new Error('No matching label list on GitLab issue board');
      return this.searchIssues({ owner: projectOwner, repo: owner === projectOwner ? repo : undefined, label: column.label.name });
    }
    if (this.bb) {
      if (!repo || owner !== projectOwner) throw new Error('Bitbucket milestones require a repository and its workspace as project owner');
      return (await this.listIssues({ owner, repo, label: status })).filter(row => row.milestone?.id === number);
    }
    const items = await this.projectItems(projectOwner, number);
    return items.filter(item => item.fieldValueByName.Status?.name === status).map(item => item.content);
  }
  async projectItems(owner, number) {
    const account = await this.client.request('users/' + encode(owner));
    const root = account.type === 'Organization' ? 'organization' : 'user';
    const query = `query($owner:String!,$number:Int!,$after:String){
      ${root}(login:$owner){projectV2(number:$number){items(first:100,after:$after){
        nodes{fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}}
        content{... on Issue{title number url state repository{name nameWithOwner owner{login}}}}}
        pageInfo{hasNextPage endCursor}
      }}}
    }`;
    const items = [];
    let after = null;
    const seen = new Set();
    do {
      const data = await this.client.request('graphql', { method: 'POST', body: { query, variables: { owner, number, after } } });
      const page = data.data?.[root]?.projectV2?.items;
      if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean' || data.errors?.length) throw new Error('Cannot read GitHub project. Check project number and token scopes.');
      for (const row of page.nodes) if (row.content?.number) items.push({ content: { ...row.content, type: 'Issue' }, fieldValueByName: { Status: row.fieldValueByName } });
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      if (page.pageInfo.hasNextPage) {
        if (typeof after !== 'string' || !after.trim() || seen.has(after)) throw new Error('Invalid GitHub project cursor');
        seen.add(after);
      }
    } while (after);
    return items;
  }
  async searchIssues(target) {
    if (target.repo) return this.listIssues(target);
    const issues = [];
    for (const project of await this.listProjects(target.owner)) {
      if (project.archived || project.has_issues === false || project.issues_enabled === false) continue;
      issues.push(...(await this.listIssues({ ...target, owner: project.owner.login, repo: project.name })));
    }
    return issues;
  }
  async save(target, body, destination = target) {
    const method = target.number ? (this.name === 'github' ? 'PATCH' : 'PUT') : 'POST';
    const { assignee } = target;
    if (assignee && this.gl) {
      const actor = assignee === '@me' ? await this.getCurrentUser() : (await this.client.request('users?username=' + encode(assignee)))[0];
      if (!actor?.id) throw new Error('Could not assign user');
      body.assignee_id = actor.id;
    }
    if (assignee && this.name === 'github' && target.type === 'issue') body.assignees = [assignee];
    const result = entity(await this.client.request(this.route(target), { method, body }), { ...target, owner: destination.owner, repo: destination.repo, provider: this.name, requireIssueReceipt: target.type === 'issue', requirePullReceipt: target.type === 'pull' });
    if (assignee && this.name === 'github' && target.type === 'pull') {
      try {
        await this.client.request(this.path(target) + '/issues/' + result.number + '/assignees', { method: 'POST', body: { assignees: [assignee] } });
      } catch {
        // gh's caller can retry creation after assignment errors. Once
        // the PR exists, report its URL without ever repeating the POST.
        console.error('Pull request saved but assignment failed: ' + result.url);
      }
    }
    if (target.labels && (this.bb || (!this.gl && target.type === 'pull'))) result.labels = await this.setLabels({ ...target, number: result.number }, target.labels);
    return result;
  }
  saveIssue(target) {
    const { title, body, state, labels } = target;
    if (this.gl) return this.save({ ...target, type: 'issue' }, { title, description: body, state_event: state && (state === 'closed' ? 'close' : 'reopen'), labels: labels?.join(',') });
    if (this.bb) return this.save({ ...target, type: 'issue' }, { title, component: target.component, kind: target.kind, content: body == null ? undefined : { raw: body }, state: state === 'closed' ? 'resolved' : state });
    return this.save({ ...target, type: 'issue' }, { title, body, state, labels });
  }
  createIssue(target) {
    return this.saveIssue(target);
  }
  updateIssue(target) {
    return this.saveIssue(target);
  }
  async savePull(target) {
    const { head, base, body, draft, state, labels } = target;
    let { title } = target;
    // A previous attempt may have committed before its response was lost.
    const transition = !!target.number && draft !== undefined;
    const request = { ...target, type: 'pull', requireDraftState: transition };
    const previous = transition ? await this.getPullRequest({ ...request, draft: undefined, requirePullReceipt: true }) : null;
    const draftOnly = title === undefined && body === undefined && !base && !head && !state && !labels && !target.assignee;
    if (previous && previous.isDraft === draft && draftOnly) return previous;
    const [branch, fork] = head?.split(':').reverse() || [];
    if (this.gl) {
      // GitLab encodes draft state in the title. Preserve it across ordinary
      // title edits until the caller explicitly marks the review ready.
      const marker = /^(?:draft:|\[draft\]|\(draft\))\s*/i;
      if (draft !== undefined) {
        title ??= previous?.title;
        if (!title) throw new Error('Missing native draft title');
        while (marker.test(title)) title = title.replace(marker, '');
        if (draft) title = 'Draft: ' + title;
      } else if (target.number && title && !marker.test(title) && (await this.getPullRequest(target)).isDraft) {
        title = 'Draft: ' + title;
      }
      const payload = { title, description: body, source_branch: branch, target_branch: base, state_event: state && (state === 'closed' ? 'close' : 'reopen'), labels: labels?.join(',') };
      if (fork) {
        payload.target_project_id = (await this.getRepository(target)).id;
        request.owner = fork;
        request.repo = target.forkRepo || target.repo;
      }
      return this.save(request, payload, target);
    }
    if (this.bb) {
      if (state === 'closed') return entity(await this.client.request(`${this.route(request)}/decline`, { method: 'POST' }), { ...request, provider: this.name, requirePullReceipt: true });
      if (target.number) title ??= (previous || (await this.getPullRequest(target))).title;
      if (transition && !title) throw new Error('Missing native draft title');
      return this.save(request, { title, description: body, source: branch ? { branch: { name: branch }, repository: fork ? { full_name: `${fork}/${target.forkRepo || target.repo}` } : undefined } : undefined, destination: base ? { branch: { name: base } } : undefined, draft });
    }
    if (previous && previous.isDraft !== draft) {
      const id = previous.node_id;
      if (typeof id !== 'string' || !id.trim()) throw new Error('Missing native GitHub node ID');
      const operation = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
      const query = `mutation($id:ID!){ ${operation}(input:{pullRequestId:$id}) { pullRequest { id } } }`;
      const result = await this.client.request('graphql', { method: 'POST', body: { query, variables: { id } } });
      if (result?.data?.[operation]?.pullRequest?.id !== id) throw new Error('GitHub rejected draft state update');
      const observed = await this.getPullRequest({ ...request, requirePullReceipt: true });
      if (observed.node_id !== id) throw new Error('Mismatched native GitHub node ID');
      if (draftOnly) return observed;
    }
    return this.save(request, { title, body, head, base, draft: target.number ? undefined : draft, state });
  }
  createPullRequest(target) {
    return this.savePull(target);
  }
  updatePullRequest(target) {
    return this.savePull(target);
  }
  markPullRequestReady(target) {
    return this.savePull({ ...target, draft: false });
  }
  commentsRoute(target) {
    return this.route(this.name === 'github' ? { ...target, type: 'issue' } : target) + (this.gl ? '/notes' : '/comments');
  }
  async comments(target) {
    return (await this.client.list(this.commentsRoute(target))).filter(item => !item.system && !item.deleted).map(item => comment(item, { ...target, provider: this.name }));
  }
  async addComment(target) {
    const { body, commentId } = target;
    if (!validId(target.number) || (commentId !== undefined && !validId(commentId)) || typeof body !== 'string' || !body.trim()) throw new Error('Invalid comment target or body');
    const base = this.commentsRoute(target);
    const path = commentId ? (this.name === 'github' ? `${this.path(target)}/issues/comments/${commentId}` : `${base}/${commentId}`) : base;
    const method = commentId ? (this.name === 'github' ? 'PATCH' : 'PUT') : 'POST';
    const saved = await this.client.request(path, { method, body: this.bb ? { content: { raw: body } } : { body } });
    const text = this.bb ? saved?.content?.raw : saved?.body;
    if (!validId(saved?.id) || (commentId !== undefined && String(saved.id) !== String(commentId)) || saved.deleted || saved.system || typeof text !== 'string' || text.replaceAll('\r\n', '\n') !== body.replaceAll('\r\n', '\n')) throw new Error('Cannot confirm comment write. Check the conversation before retrying.');
    return comment(saved, { ...target, provider: this.name });
  }
  commentOnIssue(target) {
    return this.addComment({ ...target, type: 'issue' });
  }
  commentOnPullRequest(target) {
    return this.addComment({ ...target, type: 'pull' });
  }
  async mergePullRequest(target) {
    return mergeVerifiedPull(this, { ...target, type: 'pull' });
  }
  async createGist({ filePath, filename, content, description = '', isPublic = false }) {
    const name = filename || basename(filePath);
    const text = content ?? (await readFile(filePath, 'utf8'));
    const body = this.gl ? { title: description || name, visibility: isPublic ? 'public' : 'private', files: [{ file_path: name, content: text }] } : { description, public: isPublic, files: { [name]: { content: text } } };
    let form;
    if (this.bb) {
      form = new globalThis.FormData();
      form.set('title', description || name);
      form.set('is_private', String(!isPublic));
      form.set('file', new globalThis.Blob([text]), name);
    }
    const result = await this.client.request(this.name === 'github' ? 'gists' : 'snippets', { method: 'POST', body: form ? undefined : body, form });
    return { url: web(result), id: result.id };
  }
  async getRateLimitStatus() {
    if (this.name === 'github') return this.client.request('rate_limit');
    const response = await this.client.request('user', { headersOnly: true });
    return { remaining: response.headers.get('ratelimit-remaining'), limit: response.headers.get('ratelimit-limit'), reset: response.headers.get('ratelimit-reset') };
  }
}
