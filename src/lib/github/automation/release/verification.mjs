import { verifyReleaseAccess } from './access.mjs';
import { ghApi, ghList } from '../actions.mjs';

export function validateRelease(repository, tag, id) {
  if (typeof repository !== 'string' || !/^[\w-]+\/[\w.-]+$/.test(repository) || /\/\.{1,2}$/.test(repository)) throw new Error('Invalid release repository');
  if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(tag)) throw new Error('Invalid release tag');
  if (id !== undefined && (!/^[1-9]\d*$/.test(String(id)) || !Number.isSafeInteger(Number(id)))) throw new Error('Invalid release ID');
}

export function releaseDiagnostic(error) {
  const status = /\bHTTP (\d{3})\b/.exec(error?.stderr ?? '')?.[1];
  if (status) return 'GitHub HTTP ' + status;
  if (error?.stderr !== undefined || error?.signal || error?.killed) return 'GitHub operation failed or was interrupted. Check access and inspect the release before retrying.';
  return error instanceof SyntaxError ? 'Malformed GitHub response' : error.message;
}

export async function readRelease(repository, tag, id, { allowMissing = false } = {}) {
  validateRelease(repository, tag, id);
  const base = 'repos/' + repository + '/releases/';
  let data;
  try {
    data = await ghApi(base + (id ?? 'tags/' + tag));
  } catch (error) {
    if (!allowMissing || id !== undefined || error.killed || error.signal || error.code !== 1 || !/\(HTTP 404\)/.test(error.stderr ?? '')) throw error;
    // A private repository also answers 404 when access is denied.
    await verifyReleaseAccess(repository);
    return null;
  }
  if (data?.tag_name !== tag) throw new Error('Release tag name mismatch');
  if (data.draft !== false) throw new Error('Expected a published release');
  if (data.body !== null && typeof data.body !== 'string') throw new Error('Invalid release notes');
  if (!Number.isSafeInteger(data?.id) || data.id < 1 || (id !== undefined && data.id !== Number(id)) || data.message || data.errors || data.error || data.url?.toLowerCase() !== 'https://api.github.com/' + base.toLowerCase() + data.id) throw new Error('Release identity or content not verified');
  return data;
}

// A successful process exit and a lost reply both require a fresh read.
// Never repeat a possible POST, PATCH or clobber on a transport failure.
export async function reconcileWrite(write, verify) {
  let failure;
  try {
    await write();
  } catch (error) {
    failure = error;
  }
  try {
    const result = await verify();
    if (failure) console.warn('Release write response failed. Independent verification confirmed the requested state. ' + releaseDiagnostic(failure));
    return result;
  } catch (error) {
    if (failure) console.warn('Release write was not confirmed. ' + releaseDiagnostic(failure));
    throw error;
  }
}

export async function updateNotes(repository, release, body) {
  const { tag_name: tag, id } = release;
  const read = () => readRelease(repository, tag, id);
  const current = await read();
  if (current.body !== release.body) throw new Error('Release notes changed during formatting. Inspect the live release before retrying.');
  if (current.body === body) return;
  await reconcileWrite(
    () => ghApi('repos/' + repository + '/releases/' + id, { method: 'PATCH', body: { body }, singleAttempt: true }),
    async () => {
      if ((await read()).body !== body) throw new Error('Release notes readback mismatch');
    }
  );
}

export async function relatedPulls(repository, sha) {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error('Invalid release commit');
  const prs = await ghList('repos/' + repository + '/commits/' + sha + '/pulls');
  if (prs.some(pr => typeof pr.title !== 'string' || !Number.isSafeInteger(pr.number) || pr.number < 1 || pr.message || pr.error || pr.errors)) throw new Error('Invalid release pull request page');
  return prs.filter(pr => !pr.title.includes('version packages')).map(pr => pr.number);
}

// Never trust the links in the release being checked as their own evidence.
export async function releasePulls({ repository, tag, commitHashes, passedCommitSha }, list = ghList, pulls = relatedPulls) {
  validateRelease(repository, tag);
  // Find ALL PRs that contain the release commits (Issue #1271 fix, Issue #1452 enhancement)
  // Uses commit hashes from changelog, passed commit SHA, AND merge commits between version tags
  const relatedPrNumbers = new Set();

  // Build list of all commit SHAs to look up
  const commitsToLookup = [...commitHashes];
  if (passedCommitSha && !commitsToLookup.includes(passedCommitSha)) {
    commitsToLookup.push(passedCommitSha);
  }

  // Issue #1452: When changesets are merged or don't have commit hashes,
  // find all merge commits between the previous version tag and the current one.
  // This ensures we detect ALL related PRs even when multiple PRs merge before a release.
  const endpoint = 'repos/' + repository;
  const tags = (await list(endpoint + '/tags?per_page=100')).map(row => row.name);
  if (tags.some(name => typeof name !== 'string' || !name) || new Set(tags).size !== tags.length || !tags.includes(tag)) throw new Error('Missing or incomplete release tag list');
  const previousTag = tags.slice(tags.indexOf(tag) + 1).find(name => name.startsWith('v'));
  if (previousTag) {
    const commits = await list(endpoint + '/compare/' + encodeURIComponent(previousTag) + '...' + encodeURIComponent(tag), 'commits');
    for (const commit of commits) {
      if (!Array.isArray(commit.parents) || !/^[a-f0-9]{40}$/.test(commit.sha)) throw new Error('Invalid release comparison');
      if (commit.parents.length > 1) commitsToLookup.push(commit.sha);
    }
  }
  for (const sha of new Set(commitsToLookup)) {
    for (const number of await pulls(repository, sha)) relatedPrNumbers.add(number);
  }

  // Convert Set to sorted array for consistent output
  return [...relatedPrNumbers].sort((a, b) => a - b);
}
