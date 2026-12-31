import { parseCloudUrl } from '../../lib/git-hosting/hosts.mjs';
import { isId } from './api.mjs';

function allowlist(value, valid) {
  if (!value?.trim()) return new Set();
  const entries = value
    .toLowerCase()
    .split(',')
    .map(entry => entry.trim());
  if (!entries.every(valid)) throw new Error('Invalid X allowlist');
  return new Set(entries);
}

export function commandParser({ X_BOT_USERNAME: username, X_BOT_ID: botId, X_ALLOWED_USERS, X_ALLOWED_REPOS }) {
  if (!/^\w{1,15}$/.test(username || '')) throw new Error('Set X_BOT_USERNAME without @');
  const users = allowlist(X_ALLOWED_USERS, isId);
  const repos = allowlist(X_ALLOWED_REPOS, entry => {
    if (/^[a-z\d-]+\/(?:[\w.-]+|\*)$/.test(entry)) return true;
    const target = parseCloudUrl(entry.replace(/\/\*$/, '/wildcard'));
    return target?.valid && target.type === 'repo' && entry.startsWith(target.hostname + '/');
  });

  return mention => {
    if (typeof mention?.text !== 'string') return null;
    const author = mention.author_id;
    if (!isId(author) || author === botId || (users.size && !users.has(author))) return null;
    const match = /^@(\w+)\s+solve\s+(\S+)$/i.exec(mention.text?.trim());
    if (!match || match[1].toLowerCase() !== username.toLowerCase()) return null;

    // Bind the expansion to this command's exact token. Do not follow t.co
    // redirects or pass arbitrary flags, URL suffixes or repaired input on.
    const urls = mention.entities?.urls ?? [];
    if (!Array.isArray(urls)) return null;
    const matches = urls.filter(entity => entity?.url === match[2]);
    if (matches.length > 1) return null;
    const link = matches[0]?.expanded_url ?? match[2];
    if (typeof link !== 'string') return null;
    if (/^https:\/\/(?:gitlab\.com|bitbucket\.org)\//i.test(link)) {
      const cloud = parseCloudUrl(link);
      if (!cloud?.valid || !['pull', 'issue'].includes(cloud.type)) return null;
      const path = `${cloud.hostname}/${cloud.owner}/`.toLowerCase();
      if (repos.size && !repos.has(path + cloud.repo.toLowerCase()) && !repos.has(path + '*')) return null;
      return cloud.canonical;
    }
    const target = /^https:\/\/github\.com\/([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)\/([\w.-]{1,100})\/(issues|pull)\/([1-9]\d*)\/?(?:[?#]\S*)?$/i.exec(link);
    if (!target) return null;
    const [, owner, repo, type, number] = target;
    if (owner.includes('--') || repo === '.' || repo === '..' || !Number.isSafeInteger(Number(number))) return null;
    if (repos.size && !repos.has(`${owner}/${repo}`.toLowerCase()) && !repos.has(`${owner}/*`.toLowerCase())) return null;
    return `https://github.com/${owner}/${repo}/${type.toLowerCase()}/${number}`;
  };
}
