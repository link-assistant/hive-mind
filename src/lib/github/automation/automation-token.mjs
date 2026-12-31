import { fetchJsonWithRetry } from '../../network/retry.mjs';
/** Compatibility contract for link-foundation/.github#1 until its actions ship. */
export function selectAutomationToken({ appToken = '', token = '', defaultToken = '' } = {}) {
  const layer = appToken ? 'app' : token ? 'token' : 'default';
  return { token: appToken || token || defaultToken, layer, triggersWorkflows: layer !== 'default' };
}

/** Conservative, read-only capability probe. An unknown capability uses branches. */
export async function probeRepositoryCapabilities({ token, layer, owner, administrationGranted = false, fetchImpl = fetch }) {
  if (!token || !owner || !['app', 'token'].includes(layer)) return { canCreateRepositories: false, canDeleteRepositories: false };
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' };
  try {
    if (layer === 'app') {
      // The mint step succeeds only when GitHub granted the explicitly requested
      // Administration write permission on the owner's installation.
      if (!administrationGranted) return { canCreateRepositories: false, canDeleteRepositories: false };
      const { data: organization } = await fetchJsonWithRetry(`https://api.github.com/orgs/${encodeURIComponent(owner)}`, { headers }, { fetchImpl });
      const verified = organization?.login?.toLowerCase() === owner.toLowerCase();
      return { canCreateRepositories: verified, canDeleteRepositories: verified };
    }
    const { response, data: user } = await fetchJsonWithRetry('https://api.github.com/user', { headers }, { fetchImpl });
    const scopes = (response.headers.get('x-oauth-scopes') || '').split(/,\s*/);
    const ownAccount = user?.login?.toLowerCase() === owner.toLowerCase();
    return { canCreateRepositories: Boolean(ownAccount && scopes.some(scope => ['repo', 'public_repo'].includes(scope))), canDeleteRepositories: Boolean(ownAccount && scopes.includes('delete_repo')) };
  } catch {
    return { canCreateRepositories: false, canDeleteRepositories: false };
  }
}

export function credentialSummary({ layer, triggersWorkflows }) {
  return `GitHub credentials: layer ${layer}${layer === 'default' ? ' (built-in github.token; optional credentials unavailable)' : ''}; pull request checks through ${triggersWorkflows ? 'pull_request' : 'dispatch-checks'}.`;
}
