import { GitHostingProvider } from './provider.mjs';
import { currentHost } from './context.mjs';
import { hosts } from './hosts.mjs';
import { parseUrl } from './urls.mjs';
export { parseUrl, normalizeUrl } from './urls.mjs';
export { buildUrl, parseCloudUrl } from './hosts.mjs';
export { GitHostingProvider };

export class GitHubProvider extends GitHostingProvider {
  constructor(options) {
    super('github', options);
  }
}
export class GitLabProvider extends GitHostingProvider {
  constructor(options) {
    super('gitlab', options);
  }
}
export class BitBucketProvider extends GitHostingProvider {
  constructor(options) {
    super('bitbucket', options);
  }
}
const registry = new Map(Object.entries({ github: GitHubProvider, gitlab: GitLabProvider, bitbucket: BitBucketProvider }).map(([name, Provider]) => [name, { hostnames: [hosts[name].hostname], factory: options => new Provider(options) }]));
export const registerProvider = ({ name, hostnames, factory }) => registry.set(name, { hostnames, factory });
export const getSupportedProviders = () => [...registry.keys()];
export const getProvider = (name = currentHost().name, options) => registry.get(name)?.factory(options) ?? null;
export function detectProvider(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  const host = /^(?:https?:\/\/)?(?:www\.)?([^/?#]+)/i.exec(input.trim())?.[1].toLowerCase();
  for (const [name, { hostnames }] of registry) if (hostnames.includes(host)) return { name, hostname: host };
  const parsed = parseUrl(input);
  return parsed.valid && !/^[^/]+\.[^/]+\//.test(input) ? { name: 'github', hostname: 'github.com' } : null;
}
export function getProviderForUrl(input, options) {
  const found = detectProvider(input);
  return found ? getProvider(found.name, options) : null;
}
export const isSupportedUrl = input => Boolean(getProviderForUrl(input)?.isProviderUrl(input));
