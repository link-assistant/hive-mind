// Public cloud hosts are an allowlist. Neither API origins nor credential
// destinations are taken from the URL supplied by a chat user.
export const hosts = {
  github: { name: 'github', displayName: 'GitHub', hostname: 'github.com', cliTool: 'gh', api: 'https://api.github.com/', issue: 'issues', pull: 'pull' },
  gitlab: { name: 'gitlab', displayName: 'GitLab', hostname: 'gitlab.com', cliTool: 'glab', api: 'https://gitlab.com/api/v4/', issue: '-/issues', pull: '-/merge_requests' },
  bitbucket: { name: 'bitbucket', displayName: 'Bitbucket', hostname: 'bitbucket.org', cliTool: null, api: 'https://api.bitbucket.org/2.0/', issue: 'issues', pull: 'pull-requests' },
};

// Sidecars accept jobs for any configured host. Individual workers receive
// just the variables for their target, with token values kept off argv.
const tokens = {
  github: ['GH_TOKEN', 'GITHUB_TOKEN'],
  gitlab: ['GITLAB_TOKEN', 'GLAB_TOKEN', 'GITLAB_ACCESS_TOKEN'],
  bitbucket: ['BITBUCKET_API_TOKEN', 'BITBUCKET_ACCESS_TOKEN', 'BITBUCKET_TOKEN', 'BITBUCKET_APP_PASSWORD'],
};
const identity = ['BITBUCKET_EMAIL', 'BITBUCKET_USERNAME', 'BITBUCKET_FORK_WORKSPACE'];
export const hostingEnvNames = Object.freeze([...Object.values(tokens).flat(), ...identity]);

export function hostingEnvironment(provider, env) {
  const keys = provider === 'bitbucket' ? [...tokens.bitbucket, ...identity] : tokens[provider];
  return Object.fromEntries(keys.filter(key => env[key]).map(key => [key, env[key]]));
}

export function validPath(path) {
  return typeof path === 'string' && path.split('/').every(part => /^[\w.][\w.-]*$/.test(part) && !/^\.+$/.test(part));
}

// A Bitbucket workspace slug is independent of the authenticated user's
// nickname. It selects a fork destination and never establishes ownership.
export function forkWorkspace(env = process.env) {
  const slug = env.BITBUCKET_FORK_WORKSPACE;
  if (!slug) return undefined;
  if (!validPath(slug) || slug.includes('/')) throw new Error('Invalid Bitbucket fork workspace');
  return slug;
}

// Validate the decimal spelling before coercion can silently change the target.
export function validItemNumber(value) {
  return (typeof value === 'string' || typeof value === 'number') && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

export function buildUrl({ provider = 'github', owner, repo, type = 'repo', number }) {
  const host = hosts[provider];
  const base = `https://${host.hostname}/${owner}${repo ? '/' + repo : ''}`;
  if (type === 'repo' || type === 'user') return base;
  if (type === 'issues_list') return `${base}/${host.issue}`;
  if (type === 'pulls_list') return `${base}/${provider === 'github' ? 'pulls' : host.pull}`;
  if (!['issue', 'pull'].includes(type) || !validItemNumber(number)) throw new TypeError('Expected an issue or pull request and a positive number');
  return `${base}/${host[type]}/${number}`;
}

// Scan only URL tokens, then validate each path with the same parser as solve.
export function cloudItems(text) {
  const links = String(text ?? '').match(/https:\/\/(?:gitlab\.com|bitbucket\.org)\/[\w./-]+/gi) || [];
  return links.map(link => parseCloudUrl(link.replace(/[.]+$/, ''))).filter(item => item?.valid && item.number);
}

// Validate the raw path before URL normalization can discard /../, backslashes,
// userinfo, or encoded separators. GitLab projects may have nested namespaces.
export function parseCloudUrl(original) {
  if (typeof original !== 'string') return null;
  const match = /^(?:https?:\/\/)?(?:www\.)?(gitlab\.com|bitbucket\.org)(?=\/|[?#]|$)([^?#]*)([?#]\S*)?$/i.exec(original.trim());
  if (!match) return null;
  const provider = match[1].toLowerCase() === 'gitlab.com' ? 'gitlab' : 'bitbucket';
  const { hostname } = hosts[provider];
  const invalid = { valid: false, original, hostname, provider, error: `Invalid ${hosts[provider].displayName} URL` };
  const path = match[2].slice(1).replace(/\/$/, '');
  if (!validPath(path.replace('/-/', '/'))) return invalid;
  const parts = path.split('/');
  const gitlab = provider === 'gitlab';
  const index = gitlab ? parts.indexOf('-') : parts.length > 2 ? 2 : -1;
  let type = parts.length === 1 ? 'user' : 'repo';
  let number;
  if (index >= 0) {
    if (index < 2) return invalid;
    const tail = parts.splice(index);
    if (gitlab) tail.shift();
    const [kind, id, slug] = tail;
    if (kind === 'issues' || (gitlab && kind === 'work_items')) type = id ? 'issue' : 'issues_list';
    else if (kind === (gitlab ? 'merge_requests' : 'pull-requests')) type = id ? 'pull' : 'pulls_list';
    else return invalid;
    // Bitbucket issue permalinks can carry the issue title after the ID.
    if (tail.length > 3 || (slug && (gitlab || type !== 'issue'))) return invalid;
    if (id) {
      if (!validItemNumber(id)) return invalid;
      number = Number(id);
    }
  } else if (gitlab && /\/(?:issues|merge_requests|pull|pull-requests)\/\d+$/.test(path)) return invalid;
  const repo = parts.length > 1 ? parts.pop().replace(/\.git$/, '') : undefined;
  if (repo !== undefined && !validPath(repo)) return invalid;
  const owner = parts.join('/');
  const canonical = buildUrl({ provider, owner, repo, type, number });
  return { valid: true, original, provider, hostname, protocol: 'https', path: new URL(canonical).pathname, type, owner, repo, number, canonical, normalized: canonical + (match[3] || ''), repairs: [], recovered: false };
}

// Native discussion handles stay scoped to the exact review or issue.
export function commentUrlFor(target, id) {
  const provider = parseCloudUrl(target)?.provider;
  const fragment = provider === 'gitlab' ? '#note_' : provider === 'bitbucket' ? '#comment-' : '#issuecomment-';
  return target + fragment + id;
}

export function commentIdFor(target, url) {
  const prefix = commentUrlFor(target, '');
  if (typeof url !== 'string' || !url.startsWith(prefix)) return null;
  const id = url.slice(prefix.length);
  return /^[0-9]+$/.test(id) ? id : null;
}
