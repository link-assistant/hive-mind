import { AsyncLocalStorage } from 'node:async_hooks';
import { buildUrl, hosts, parseCloudUrl } from './hosts.mjs';

// Each CLI runs one target. The long-lived bot may be handling requests
// for different hosts concurrently, including identically named projects.
const requests = new AsyncLocalStorage();
let cliTarget;
export const currentTarget = () => requests.getStore() ?? cliTarget ?? { provider: 'github' };
export const currentHost = () => hosts[currentTarget().provider || 'github'];
export const withTarget = (target, fn) => requests.run(typeof target === 'string' ? (parseCloudUrl(target) ?? { provider: 'github' }) : (target ?? currentTarget()), fn);
export function selectCliTarget(input) {
  const parsed = input?.valid ? input : parseCloudUrl(input);
  if (parsed && !parsed.valid) throw new Error(parsed.error);
  cliTarget = parsed;
  return currentHost();
}
export const repositoryUrl = (owner, repo) => buildUrl({ provider: currentHost().name, owner, repo });
export function branchUrlFor(repository, branch) {
  const name = currentHost().name;
  const path = name === 'gitlab' ? '/-/tree/' : name === 'bitbucket' ? '/src/' : '/tree/';
  return repositoryUrl(repository) + path + String(branch).split('/').map(encodeURIComponent).join('/');
}

export const issueUrlFor = (owner, repo, number) => buildUrl({ provider: currentHost().name, owner, repo, number, type: 'issue' });
export const pullUrlFor = (owner, repo, number) => buildUrl({ provider: currentHost().name, owner, repo, number, type: 'pull' });

// GitHub addresses PR discussions through the issue API. Other services
// assign issue and review numbers independently, including within a project.
export function conversationPath(owner, repo, number, type = 'pull', id = null) {
  const root = `repos/${owner}/${repo}`;
  if (currentHost().name === 'github') return id ? `${root}/issues/comments/${id}` : `${root}/issues/${number}/comments`;
  return root + (type === 'issue' ? `/issues/${number}/comments` : `/pulls/${number}/conversation`) + (id ? '/' + id : '');
}
