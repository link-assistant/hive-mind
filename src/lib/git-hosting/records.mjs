import { buildUrl } from './hosts.mjs';

export const user = value => value && { ...value, login: value.login || value.username || value.nickname || value.slug || value.display_name };
export const web = value => value?.html_url || value?.web_url || value?.links?.html?.href;
const dateFields = data => {
  const createdAt = data.created_at || data.created_on;
  const updatedAt = data.updated_at || data.updated_on;
  return { createdAt, updatedAt, created_at: createdAt, updated_at: updatedAt };
};

export function repository(data, fullName) {
  const nameWithOwner = data.path_with_namespace || data.full_name || fullName;
  const name = nameWithOwner.split('/').pop();
  const owner = { login: nameWithOwner.slice(0, -name.length - 1) };
  const parent = data.forked_from_project || data.parent;
  const branch = data.default_branch || data.mainbranch?.name;
  const visibility = data.visibility ?? (data.is_private || data.private ? 'private' : 'public');
  const roles = data.permissions;
  let permissions = roles;
  // GitLab returns both keys with null values for an authenticated reader
  // outside the project. Omitted permissions still mean access is unknown.
  if (roles && ('project_access' in roles || 'group_access' in roles)) {
    const level = Math.max(roles.project_access?.access_level ?? 0, roles.group_access?.access_level ?? 0);
    permissions = { push: level >= 30, admin: level >= 40 };
  }
  const allowForking = data.fork_policy ? data.fork_policy !== 'no_forks' : data.forking_access_level ? data.forking_access_level !== 'disabled' : data.allow_forking;
  const upstream = parent ? repository(parent, parent.full_name || parent.path_with_namespace) : null;
  return { ...data, name, owner, nameWithOwner, full_name: nameWithOwner, url: web(data), html_url: web(data), default_branch: branch, defaultBranchRef: branch ? { name: branch } : null, private: visibility !== 'public', isPrivate: visibility !== 'public', visibility, permissions, allow_forking: allowForking, archived: !!data.archived, isArchived: !!data.archived, fork: !!parent || !!data.fork, isFork: !!parent || !!data.fork, parent: upstream, source: data.source || upstream };
}

export function comment(data, target) {
  const author = user(data.author || data.user);
  const body = data.body ?? data.content?.raw ?? '';
  const url = web(data) || (target?.provider === 'gitlab' ? `${buildUrl(target)}#note_${data.id}` : undefined);
  return { ...data, ...dateFields(data), body, url, html_url: url, author, user: author, databaseId: data.id };
}

// Display defaults (a global ID, empty text or CLOSED) are unsafe for
// deciding whether an issue already has an open pull request.
function validatePullLink(data, provider) {
  const local = provider === 'gitlab' ? data?.iid : provider === 'bitbucket' ? data?.id : data?.number;
  const text = provider === 'github' ? data?.body : data?.description;
  if (!Number.isSafeInteger(local) || local <= 0 || local !== (data.iid ?? data.number ?? data.id) || !/^(?:open|opened|closed|merged|declined|superseded)$/i.test(data.state) || (text !== null && typeof text !== 'string')) throw new Error('Incomplete PR lookup for ' + provider);
}

export function entity(data, target) {
  if (target.requirePullIdentity && (web(data) !== buildUrl({ ...target, type: 'pull', number: data.iid ?? data.id }) || data.error || data.errors)) throw new Error('Missing native pull identity');
  if (target.requirePullState) {
    const id = target.provider === 'gitlab' ? data?.iid : data?.id;
    const merged = /^merged$/i.test(data?.state);
    if (!web(data) || data.error || data.errors || id !== Number(target.number) || !/^(open|opened|closed|merged|declined|superseded)$/i.test(data.state) || (!merged && (data.merged_at || data.merged === true)) || (merged && data.merged === false)) throw new Error('Invalid native PR state');
  }
  if (target.requirePullLinks) validatePullLink(data, target.provider);
  if (target.requireMergeIdentity && (!web(data) || data.error || data.errors || (target.provider !== 'bitbucket' && !Array.isArray(data.labels)))) throw new Error('Missing native merge target identity or labels');
  const { type, owner, repo } = target;
  const number = data.iid ?? data.number ?? data.id;
  if (target.requirePullReceipt || target.requireIssueReceipt) {
    const nativeUrl = target.provider === 'github' ? data.html_url : target.provider === 'gitlab' ? data.web_url : data.links?.html?.href;
    if (typeof nativeUrl !== 'string' || nativeUrl !== web(data)) throw new Error('Missing or inconsistent native receipt URL');
  }
  if (target.requirePullReceipt) {
    const local = target.provider === 'gitlab' ? data.iid : target.provider === 'bitbucket' ? data.id : data.number;
    if (!Number.isSafeInteger(local) || local <= 0 || local !== number || (target.number && Number(target.number) !== local)) throw new Error('Missing native pull number');
    // A fork may submit a GitLab MR from its own endpoint, but the
    // resulting review belongs to the destination project.
    const expected = buildUrl({ ...target, type: 'pull', number });
    const actual = web(data);
    if (typeof actual !== 'string' || (target.provider === 'github' ? actual.toLowerCase() !== expected.toLowerCase() : actual !== expected)) throw new Error('Invalid native pull receipt');
  }
  if (target.requireLabels && (!Array.isArray(data.labels) || !data.labels.every(item => typeof (target.provider === 'github' ? item?.name : item) === 'string'))) throw new Error('Missing native label set');
  if (target.requireDraftState && (typeof data.draft !== 'boolean' || (data.work_in_progress !== undefined && data.work_in_progress !== data.draft) || (target.draft !== undefined && data.draft !== target.draft))) throw new Error('Missing or mismatched native draft state');
  if (target.requireIssueIdentity || target.requireIssueReceipt) {
    // A display URL synthesized from a global database ID isn't a receipt.
    const local = target.provider === 'gitlab' ? data.iid : target.provider === 'bitbucket' ? data.id : data.number;
    if (!Number.isSafeInteger(local) || local <= 0 || local !== number || !web(data)) throw new Error('Missing native issue identity');
  }
  if (target.requireIssueReceipt) {
    const expected = buildUrl({ ...target, type: 'issue', number });
    const url = web(data);
    const same = target.provider === 'github' ? url.toLowerCase() === expected.toLowerCase() : url === expected;
    const permalink = target.provider === 'bitbucket' && url.startsWith(expected + '/') && /^[\w.-]+$/.test(url.slice(expected.length + 1));
    const workItem = target.provider === 'gitlab' && url === expected.replace('/-/issues/', '/-/work_items/');
    if ((!same && !permalink && !workItem) || data.error || data.errors || (target.number && Number(target.number) !== number)) throw new Error('Invalid native issue receipt');
    if (target.requireIssueState && !/^(open|opened|new|on hold|wontfix-reopened|reopened|closed|resolved|invalid|duplicate|wontfix|closed as duplicate)$/i.test(data.state)) throw new Error('Missing issue state');
    if (target.requireIssueBody) {
      const text = target.provider === 'github' ? data.body : target.provider === 'gitlab' ? data.description : data.content?.raw;
      if (text !== null && typeof text !== 'string') throw new Error('Incomplete native issue body');
    }
    if (target.state === 'open' && !/^(open|opened|new|on hold|wontfix-reopened|reopened)$/i.test(data.state)) throw new Error('Incomplete open issue lookup');
  }
  if (target.requireMetadata) {
    const complete = target.provider === 'gitlab' ? Array.isArray(data.labels) && data.labels.every(label => typeof label === 'string' && label.trim()) : Object.hasOwn(data, 'component') && (data.component === null || (typeof data.component?.name === 'string' && data.component.name.trim()));
    if (!complete || typeof data.state !== 'string' || !data.state.trim()) throw new Error('Missing native issue metadata');
  }
  const url = web(data) || buildUrl({ ...target, number });
  const author = user(data.author || data.reporter || data.user);
  const merged = !!data.merged_at || data.merged === true || data.state?.toUpperCase() === 'MERGED';
  const state = merged ? 'MERGED' : /^(open|opened|new|on hold|wontfix-reopened|reopened)$/i.test(data.state) ? 'OPEN' : 'CLOSED';
  const body = data.description ?? data.summary?.raw ?? data.body ?? data.content?.raw ?? '';
  const labels = (data.labels || (data.component ? [data.component] : [])).map(label => (typeof label === 'string' ? { name: label } : label));
  const value = { ...data, ...dateFields(data), number, body, author, user: author, state, url, html_url: url, labels, repository: { nameWithOwner: `${owner}/${repo}`, owner: { login: owner }, name: repo } };
  if (type !== 'pull') return data.kind ? { ...value, issueType: { id: data.kind, name: data.kind } } : value;
  const headRefName = data.source_branch || data.source?.branch?.name || data.head?.ref;
  const headRefOid = data.sha || data.source?.commit?.hash || data.head?.sha;
  const baseRefName = data.target_branch || data.destination?.branch?.name || data.base?.ref;
  const baseRefOid = data.diff_refs?.base_sha || data.destination?.commit?.hash || data.base?.sha;
  const source = data.source?.repository?.full_name || data.sourceProject?.path_with_namespace || data.head?.repo?.full_name || `${owner}/${repo}`;
  const projectUrl = buildUrl({ provider: target.provider, owner: source });
  const headRepository = repository({ html_url: projectUrl, clone_url: projectUrl + '.git', ...(data.head?.repo || data.source?.repository || data.sourceProject), full_name: source }, source);
  const headRepositoryOwner = headRepository.owner;
  const isCrossRepository = source !== `${owner}/${repo}` || (data.source_project_id != null && data.source_project_id !== data.target_project_id);
  const maintainerCanModify = target.provider === 'gitlab' ? headRepository.permissions?.push === true || (data.allow_collaboration ?? data.allow_maintainer_to_push) : data.maintainer_can_modify;
  const isDraft = !!(data.draft || data.work_in_progress);
  const detail = data.detailed_merge_status;
  const conflict = data.has_conflicts || data.mergeable === false || detail === 'conflict' || (!detail && data.merge_status === 'cannot_be_merged');
  const blocked = ['not_approved', 'ci_must_pass', 'discussions_not_resolved', 'requested_changes', 'status_checks_must_pass', 'security_policy_violations', 'merge_request_blocked', 'need_rebase'].includes(detail);
  const clean = data.mergeable === true || data.detailed_merge_status === 'mergeable' || (!data.detailed_merge_status && data.merge_status === 'can_be_merged');
  const mergeStateStatus = conflict ? 'DIRTY' : isDraft ? 'DRAFT' : blocked ? 'BLOCKED' : data.mergeable_state?.toUpperCase() || (clean ? 'CLEAN' : 'UNKNOWN');
  const mergedAt = data.merged_at || (merged ? data.closed_on || value.updatedAt : null);
  return { ...value, headRefName, headRefOid, baseRefName, baseRefOid, headRepository, headRepositoryOwner, isCrossRepository, isDraft, draft: isDraft, merged, mergedAt, merged_at: mergedAt, mergeStateStatus, mergeable: conflict ? 'CONFLICTING' : clean ? 'MERGEABLE' : 'UNKNOWN', merge_commit_sha: data.merge_commit_sha || data.merge_commit?.hash, maintainerCanModify, maintainer_can_modify: maintainerCanModify, head: data.head || { ref: headRefName, sha: headRefOid, repo: headRepository, user: headRepositoryOwner }, base: data.base || { ref: baseRefName, sha: baseRefOid, repo: { full_name: `${owner}/${repo}` } } };
}

export function restEntity(value) {
  return { ...value, state: value.state === 'OPEN' ? 'open' : 'closed', mergeable: value.mergeable === 'UNKNOWN' ? null : value.mergeable === 'MERGEABLE' };
}
