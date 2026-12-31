import { readFile } from 'node:fs/promises';
import { api, project, pullFiles, reviews } from './api.mjs';
import { runs, statuses, mergeability, viewRun } from './checks.mjs';
import { pullRequestClosesIssue } from '../github/linking.mjs';
import { entity } from './records.mjs';
import { execute } from './transport.mjs';

const aliases = { '-R': 'repo', '-X': 'method', '-f': 'raw-field', '-F': 'field', '-H': 'header', '-q': 'jq', '-L': 'limit', '-s': 'state', '-t': 'title', '-b': 'body', '-B': 'base', '-l': 'label', '-a': 'assignee', '-d': 'draft', '-D': 'description' };
const flags = new Set(['log', 'log-failed', 'paginate', 'slurp', 'silent', 'public', 'private', 'draft', 'undo', 'delete-branch', 'squash', 'merge', 'rebase', 'yes', 'comments', 'name-only', 'patch', 'include', 'verbose', 'force', 'admin', 'clone', 'remote', 'web', 'show-token', 'json-output', 'approve', 'request-changes', 'comment-only']);
async function readInput(path) {
  if (path !== '-') return readFile(path, 'utf8');
  let result = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) result += chunk;
  return result;
}
async function options(argv) {
  const values = [];
  const opts = {};
  const fields = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('-') || arg === '-') {
      values.push(arg);
      continue;
    }
    const [option] = arg.split('=');
    const key = aliases[option] || option.slice(2);
    const value = key === 'comment' && values[1] === 'review' ? true : option !== arg ? arg.slice(option.length + 1) : flags.has(key) ? true : argv[++i];
    if (value === undefined) throw new Error(`Missing value for ${option}`);
    if (key === 'raw-field' || key === 'field') {
      const at = value.indexOf('=');
      if (at < 1) throw new Error('Expected key=value');
      const name = value.slice(0, at);
      let item = value.slice(at + 1);
      if (key === 'field') {
        if (item.startsWith('@')) item = await readInput(item.slice(1));
        else if (/^(?:true|false|null|-?\d+)$/.test(item)) item = JSON.parse(item);
      }
      if (name.endsWith('[]')) (fields[name.slice(0, -2)] ??= []).push(item);
      else fields[name] = item;
    } else if (key === 'label') (opts.labels ??= []).push(value);
    else opts[key] = value;
  }
  if (opts['body-file']) opts.body = await readInput(opts['body-file']);
  return { values, opts, fields };
}
function searchMatches(row, search, target) {
  if (!search) return true;
  if (search.startsWith('head:')) return row.headRefName?.startsWith(search.slice(5));
  const id = search.match(/(?:linked:issue-|#)(\d+)/)?.[1];
  if (id) return pullRequestClosesIssue(row, Number(id), target.owner, target.repo);
  return [row.title, row.body].some(value => value?.toLowerCase().includes(search.toLowerCase()));
}
async function run(p, defaultRepo, values, o, fields) {
  const [kind, action, id, directory] = values;
  if (kind === 'api') {
    const body = o.input ? JSON.parse(await readInput(o.input)) : fields;
    const method = o.method || (Object.keys(body).length ? 'POST' : 'GET');
    let endpoint = action;
    if (method === 'GET' && Object.keys(fields).length) endpoint += (action.includes('?') ? '&' : '?') + new globalThis.URLSearchParams(fields);
    return api(p, endpoint, { method, body, paginate: o.paginate, defaultRepo, fields: o.jq });
  }
  if (kind === 'auth' && action === 'status') return (await p.verifyAuth())?.login ?? 'GitHub App installation';
  if (kind === 'gist' && action === 'create') return (await p.createGist({ filePath: id, description: o.description, isPublic: !!o.public })).url;
  if (kind === 'project' && action === 'item-list' && p.name === 'github') return { items: await p.projectItems(o.owner, Number(id)) };
  if (kind === 'search' && ['issues', 'prs'].includes(action) && p.name === 'github') {
    const type = action === 'issues' ? 'issue' : 'pull';
    const query = values.slice(2).join(' ') + ' is:' + (type === 'issue' ? 'issue' : 'pr');
    const data = await p.client.list('search/issues?q=' + encodeURIComponent(query), { limit: Number(o.limit) || 100, key: 'items' });
    return data.map(item => entity(item, { ...project(new URL(item.repository_url).pathname.slice(7)), provider: p.name, type }));
  }
  const url = p.isProviderUrl(id) && /^https:\/\//.test(id) ? p.parseUrl(id) : null;
  const repository = o.repo?.startsWith('https://') ? p.parseUrl(o.repo) : null;
  if (repository && (!repository.valid || repository.type !== 'repo')) throw new Error('Invalid repository URL');
  const repo = url || repository || project(o.repo || (kind === 'repo' && id) || defaultRepo);
  p.path(repo);
  if (kind === 'repo') {
    if (action === 'view') return p.getRepository(repo);
    if (action === 'clone') return p.cloneRepository({ ...repo, directory });
    if (action === 'fork') return (await p.forkRepository({ ...repo, name: o['fork-name'] })).url;
    if (action === 'delete' && o.yes) return p.client.request(p.path(repo), { method: 'DELETE' });
  }
  const limit = o.limit ? Number(o.limit) : undefined;
  if (kind === 'run' && action === 'view') return viewRun(p, repo, id, o);
  if (kind === 'run' && action === 'list') return runs(p, repo, { sha: o.commit, branch: o.branch, limit });
  if (kind === 'label' && action === 'create' && p.gl) return p.client.request(p.path(repo) + '/labels', { method: 'POST', body: { name: id, color: '#' + (o.color || '428BCA'), description: o.description } });
  if (kind !== 'pr' && kind !== 'issue') throw new Error(`Unsupported ${p.name} command: ${kind} ${action}`);
  const target = { ...repo, type: kind === 'pr' ? 'pull' : 'issue', number: url?.number || id };
  if (url && url.type !== target.type) throw new Error('Wrong entity type');
  const keys = o.json?.split(',') || [];
  if (kind === 'issue' && (action === 'create' || (action === 'view' && keys.includes('number') && keys.includes('url')))) {
    target.requireIssueReceipt = true;
    target.requireIssueBody = keys.includes('body');
    target.requireIssueState = action === 'view' && keys.includes('state');
  }
  // Queue reads require native identities before display defaults are applied.
  if (['list', 'view'].includes(action) && ['url', 'labels', 'state', 'number', 'createdAt'].every(key => keys.includes(key))) {
    if (kind === 'issue') target.requireIssueReceipt = true;
    else target.requirePullLinks = true;
    target.requireMergeIdentity = true;
  }
  if (kind === 'pr' && action === 'view' && ['number', 'url', 'mergedAt', 'state', 'headRefOid'].every(key => keys.includes(key))) target.requirePullState = true;
  const needsChecks = p.bb && kind === 'pr' && keys.some(key => ['mergeable', 'mergeStateStatus'].includes(key));
  const needsLabels = p.bb && keys.includes('labels') && !(action === 'list' && o.labels?.length);
  async function addBitbucketFields(row) {
    const item = { ...target, number: row.number };
    if (needsChecks && row.state === 'OPEN' && !row.isDraft) Object.assign(row, await mergeability(p, item));
    if (needsLabels) row.labels = await p.labels(item);
  }
  if (action === 'list') {
    const requirePullLinks = kind === 'pr' && (keys.includes('body') || /(?:linked:issue-|#)\d+/.test(o.search || ''));
    const rows = await p.listEntities({ ...target, requirePullLinks, head: o.head, state: o.state, label: o.labels?.join(','), limit: o.search || o.base || o.author ? undefined : limit });
    const matches = rows.filter(row => searchMatches(row, o.search, target) && (!o.base || o.base === row.baseRefName) && (!o.author || o.author === row.author?.login)).slice(0, limit);
    if (needsChecks || needsLabels) {
      for (const row of matches) await addBitbucketFields(row);
    }
    return matches;
  }
  if (action !== 'create' && !target.number) throw new Error('Missing issue or pull request number');
  if (action === 'view') {
    const row = await p.getEntity(target);
    if (target.type === 'pull' && keys.some(key => ['headRepository', 'headRepositoryOwner', 'maintainerCanModify'].includes(key))) {
      if ((p.gl && row.source_project_id === null) || (p.bb && row.source?.repository === null)) throw new Error('Cannot verify a removed source repository');
    }
    if (p.bb && row.isCrossRepository && keys.includes('maintainerCanModify')) {
      row.maintainerCanModify = await p.checkWritePermission(row.headRepositoryOwner.login, row.headRepository.name);
    }
    if (needsChecks || needsLabels) await addBitbucketFields(row);
    if (keys.includes('comments') || o.comments) row.comments = await p.comments(target);
    if (keys.includes('commits')) {
      const commits = await p.client.list(p.route(target) + '/commits');
      row.commits = commits.map(item => ({ ...item, oid: item.id || item.hash || item.sha, messageHeadline: (item.message || item.commit?.message || '').split('\n')[0] }));
    }
    if (keys.includes('files')) row.files = (await pullFiles(p, target)).map(file => ({ ...file, path: file.filename }));
    if (keys.includes('reviews')) row.reviews = await reviews(p, target);
    if (keys.includes('statusCheckRollup')) row.statusCheckRollup = await statuses(p, target, row.headRefOid);
    const mergeId = row.merge_commit_sha || row.merge_commit?.hash;
    row.mergeCommit = mergeId ? { oid: mergeId } : null;
    return row;
  }
  if (action === 'checkout' && kind === 'pr') {
    const row = await p.getPullRequest(target);
    const ref = p.gl ? 'merge-requests/' + row.number + '/head' : p.bb ? 'pull-requests/' + row.number + '/from' : 'pull/' + row.number + '/head';
    const { gitCmdRetry } = await import('../../lib.mjs');
    await gitCmdRetry(() => execute('git', ['fetch', 'origin', 'refs/' + ref]), { label: 'fetch review ref' });
    return execute('git', ['checkout', '--detach', 'FETCH_HEAD']);
  }
  if (action === 'review' && kind === 'pr') {
    const route = p.route(target);
    if (p.name === 'github') return p.client.request(route + '/reviews', { method: 'POST', body: { event: o.approve ? 'APPROVE' : o['request-changes'] ? 'REQUEST_CHANGES' : 'COMMENT', body: o.body } });
    if (o.body) await p.addComment({ ...target, body: o.body });
    if (o['request-changes'] && p.gl) {
      const query = 'mutation($path:ID!,$iid:String!){mergeRequestRequestChanges(input:{projectPath:$path,iid:$iid}){errors mergeRequest{id}}}';
      const data = await p.client.request('graphql', { method: 'POST', body: { query, variables: { path: target.owner + '/' + target.repo, iid: String(target.number) } } });
      if (!data.data?.mergeRequestRequestChanges?.mergeRequest) throw new Error('GitLab rejected change request');
      return '';
    }
    if (o.approve || o['request-changes']) return p.client.request(route + (o.approve ? '/approve' : '/request-changes'), { method: 'POST' });
    return '';
  }
  if (action === 'comment') return (await p.addComment({ ...target, body: o.body })).url || '';
  if (action === 'checks') {
    const pull = await p.getPullRequest(target);
    return statuses(p, target, pull.headRefOid);
  }
  if (action === 'diff') {
    if (p.bb && !o['name-only']) return p.client.request(p.route(target) + '/diff', { raw: true });
    const files = await pullFiles(p, target);
    return files.map(file => (o['name-only'] ? file.filename : `diff --git a/${file.previous_filename || file.filename} b/${file.filename}\n${file.patch || ''}`)).join('\n');
  }
  if (kind === 'pr' && action === 'merge') return p.mergePullRequest({ ...target, method: o.squash ? 'squash' : o.rebase ? 'rebase' : 'merge', sha: o['match-head-commit'], deleteBranch: o['delete-branch'] });
  if (kind === 'pr' && action === 'ready') return (await p.savePull({ ...target, draft: !!o.undo })).url;
  if (['create', 'edit', 'close', 'reopen'].includes(action)) {
    const state = action === 'close' ? 'closed' : action === 'reopen' ? 'open' : undefined;
    let labels = o.labels;
    if (o['add-label'] || o['remove-label']) {
      const current = (await p.labels(target)).map(item => item.name);
      labels = [...new Set([...current, ...(o['add-label']?.split(',') || [])])].filter(name => !(o['remove-label']?.split(',') || []).includes(name));
    }
    if (action === 'edit' && labels && o.title === undefined && o.body === undefined && !o.base && !o.head) {
      await p.setLabels(target, labels);
      return p.buildUrl(target);
    }
    const fork = o['fork-project'] && project(o['fork-project']);
    const change = { ...target, assignee: o.assignee, forkRepo: fork?.repo, kind: p.bb ? o.type : undefined, title: o.title, body: o.body, base: o.base, head: fork ? fork.owner + ':' + o.head.split(':').at(-1) : o.head, draft: o.draft, labels, state };
    if (o.comment) await p.addComment({ ...target, body: o.comment });
    const result = await (kind === 'pr' ? p.savePull(change) : p.saveIssue(change));
    return result.url;
  }
  throw new Error(`Unsupported ${p.name} ${kind} operation: ${action}`);
}

export async function dispatch(provider, argv, defaultRepo) {
  const { opts, values, fields } = await options(argv);
  const result = await run(provider, defaultRepo, values, opts, fields);
  if (opts.silent || result == null) return '';
  const pages = opts.paginate && values[0] === 'api' && values[1] === 'graphql';
  const data = opts.slurp && !pages ? [result] : result;
  if (pages && !opts.slurp) {
    const output = result.map(page => JSON.stringify(page)).join('\n');
    return opts.jq ? execute('jq', ['-r', opts.jq], output) : output;
  }
  if (opts.jq) return execute('jq', ['-r', opts.jq], JSON.stringify(data));
  return typeof data === 'string' ? data : JSON.stringify(data);
}
