import { currentHost } from '../../git-hosting/context.mjs';
import { forkWorkspace, parseCloudUrl, validPath } from '../../git-hosting/hosts.mjs';

export function forkDestination(login, env = process.env) {
  return currentHost().name === 'bitbucket' ? forkWorkspace(env) || login : login;
}

export function forkRepositoryName(owner, repo, prefix) {
  return prefix ? `${owner.replaceAll('/', '-')}-${repo}` : repo;
}

export function sameRepositoryPath(left, right) {
  if (!validPath(left) || !validPath(right)) return false;
  return currentHost().name === 'github' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export const namespaceOf = fullName => fullName.slice(0, fullName.lastIndexOf('/'));
export const comparisonSource = fullName => (currentHost().name === 'github' ? namespaceOf(fullName) : fullName);

const OWNER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const REPOSITORY_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const FULL_NAME_IN_TEXT_PATTERN = /(?:^|\s)([A-Za-z0-9_-]+\/[A-Za-z0-9._-]+)(?=$|\s|[),.;:])/g;

function trimOutputToken(token) {
  return token.replace(/^[<([{'"`]+/, '').replace(/[>\])}'"`.,;]+$/, '');
}

function stripGitSuffix(repositoryName) {
  return repositoryName.endsWith('.git') ? repositoryName.slice(0, -4) : repositoryName;
}

function normalizeRepositoryFullName(owner, repositoryName) {
  if (!validPath(owner) || !validPath(repositoryName)) return null;
  if (!OWNER_NAME_PATTERN.test(owner)) return null;
  if (!REPOSITORY_NAME_PATTERN.test(repositoryName)) return null;
  return `${owner}/${repositoryName}`;
}

function parseGitHubRepositoryUrlToken(token) {
  const cleaned = trimOutputToken(token);
  // Match the original path. URL normalization would hide traversal and
  // accepting arbitrary suffixes would treat issue or PR links as forks.
  const match = /^(?:git@github\.com:|(?:(?:https?:\/\/|ssh:\/\/git@)?github\.com\/))([^/]+)\/([^/]+)\/?$/i.exec(cleaned);
  if (!match) return null;
  const [, owner, repositoryName] = match;
  return normalizeRepositoryFullName(owner, stripGitSuffix(repositoryName || ''));
}

/**
 * Parse the repository full name returned by `gh repo fork`.
 *
 * GitHub repository names can contain dots, notably GitHub Pages names like
 * `parking.github.io`. The previous inline regex only accepted letters,
 * digits, underscores, and dashes, so it truncated dotted fork names and
 * verified the wrong repository.
 *
 * @param {string} output
 * @returns {string|null}
 */
export function parseForkFullNameFromGhOutput(output) {
  const text = String(output || '');
  const host = currentHost();
  const candidates = new Set();
  for (const token of text.match(/\S+/g) || []) {
    if (host.name === 'github') {
      const parsed = parseGitHubRepositoryUrlToken(token);
      if (parsed) candidates.add(parsed);
    } else {
      const target = parseCloudUrl(trimOutputToken(token));
      if (target?.valid && target.provider === host.name && target.type === 'repo') candidates.add(`${target.owner}/${target.repo}`);
    }
  }
  if (!candidates.size && host.name === 'github') {
    for (const match of text.matchAll(FULL_NAME_IN_TEXT_PATTERN)) {
      const name = normalizeRepositoryFullName(...trimOutputToken(match[1]).split('/'));
      if (name) candidates.add(name);
    }
  }
  return candidates.size === 1 ? [...candidates][0] : null;
}
