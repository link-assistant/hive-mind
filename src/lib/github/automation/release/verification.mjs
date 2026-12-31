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
    const repo = await ghApi('repos/' + repository);
    if (repo?.full_name?.toLowerCase() !== repository.toLowerCase() || repo.permissions?.push !== true || repo.message || repo.errors || repo.error) throw new Error('Release creation access not verified', { cause: error });
    return null;
  }
  if (!Number.isSafeInteger(data?.id) || data.id < 1 || (id !== undefined && data.id !== Number(id)) || data.tag_name !== tag || data.draft !== false || data.message || data.errors || data.error || data.url?.toLowerCase() !== 'https://api.github.com/' + base.toLowerCase() + data.id || (data.body !== null && typeof data.body !== 'string')) throw new Error('Release identity or content not verified');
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
