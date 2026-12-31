import { gh, ghApi } from '../automation/actions.mjs';

export function repositoryEndpoint(repository) {
  if (!/^[\w-]+\/[\w.-]+$/.test(repository) || /\/\.{1,2}$/.test(repository)) throw new Error('Expected a GitHub owner/repository');
  return 'repos/' + repository;
}

export async function protectBranch(repository, branch, request = ghApi) {
  const base = repositoryEndpoint(repository);
  const name = branch ?? (await request(base))?.default_branch;
  if (typeof name !== 'string' || !name.trim() || /^\.{1,2}$/.test(name)) throw new Error('Cannot determine branch to protect');
  const path = base + '/branches/' + encodeURIComponent(name);
  const current = await request(path);
  if (current?.name !== name || typeof current.protected !== 'boolean') throw new Error('Cannot verify branch identity or protection');
  const endpoint = path + '/protection';
  if (!current.protected) {
    const body = { required_status_checks: null, enforce_admins: false, required_pull_request_reviews: { dismiss_stale_reviews: false, require_code_owner_reviews: false, required_approving_review_count: 0, require_last_push_approval: false }, restrictions: null, allow_force_pushes: false, allow_deletions: false, block_creations: false, required_conversation_resolution: false, lock_branch: false, allow_fork_syncing: false };
    await request(endpoint, { method: 'PUT', body, singleAttempt: true });
  }
  // Existing protection can require stricter checks. Never replace it with test defaults.
  const rules = await request(endpoint);
  if (!Number.isInteger(rules?.required_pull_request_reviews?.required_approving_review_count) || rules.allow_force_pushes?.enabled !== false || rules.allow_deletions?.enabled !== false) throw new Error('Cannot verify required pull requests, blocked force pushes and deletion. Inspect branch settings before retrying.');
  return name;
}

export async function deleteTestRepository(owner, repo, includeArchived, { request = ghApi, execute = gh } = {}) {
  const fullName = owner + '/' + repo.name;
  const endpoint = repositoryEndpoint(fullName);
  const current = await request(endpoint);
  if (!repo.id || current?.node_id !== repo.id || current.full_name !== fullName || typeof current.archived !== 'boolean' || (current.archived && !includeArchived)) throw new Error('Repository identity or archival status changed before cleanup');
  // A 404 after a deletion could also indicate lost access. Require GitHub's explicit 204.
  const receipt = await execute(['api', endpoint, '--method', 'DELETE', '--include'], { maxAttempts: 1, transientMaxAttempts: 1 });
  if (!/^HTTP\/\S+ 204\b/.test(receipt)) throw new Error('Repository deletion unconfirmed, inspect before retrying');
}

export function verifyFixtureIssue(repository, url) {
  if (!url?.startsWith(`https://github.com/${repository}/issues/`) || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/[1-9]\d*$/.test(url)) throw new Error('Missing issue receipt for the created repository');
}

export async function verifyFixturePush(repository, sha, request = ghApi) {
  if (!/^[a-f0-9]{40}$/.test(sha) || (await request(repositoryEndpoint(repository) + '/branches/main'))?.commit?.sha !== sha) throw new Error('Remote main does not confirm the fixture commit');
}
