import { fetchWithRetry } from '../../../network/retry.mjs';
import { ghApi, ghList } from '../actions.mjs';

// Installation tokens can lack user permissions in GET /repos. Ask GitHub
// whether this very credential can open a push session. Only read the Git
// service advertisement. Never submit a command, pack or ref update.
export async function verifyReleaseAccess(repository, { api = ghApi, token = process.env.GH_TOKEN, request = globalThis.fetch } = {}) {
  if (!/^[\w-]+\/[\w.-]+$/u.test(repository) || /\/\.{1,2}$/u.test(repository)) throw new Error('Invalid release repository');
  const repo = await api('repos/' + repository);
  if (!repo || ['message', 'error', 'errors'].some(key => Object.hasOwn(repo, key))) throw new Error('Repository metadata missing or contains an error');
  if (typeof repo.full_name !== 'string' || repo.full_name.toLowerCase() !== repository.toLowerCase()) throw new Error('Release repository identity mismatch');
  const push = repo.permissions?.push;
  if (push === false) throw new Error('Repository explicitly denied push access');
  if (push !== undefined && push !== true) throw new Error('Malformed repository push permission');
  const installation = token?.startsWith('ghs_');
  if (!installation && push !== true) throw new Error('Repository push permission absent for non-installation credential');
  if (!token) return;
  let response;
  try {
    response = await fetchWithRetry(
      'https://github.com/' + repository + '.git/info/refs?service=git-receive-pack',
      {
        headers: { authorization: 'Basic ' + Buffer.from('x-access-token:' + token).toString('base64') },
        redirect: 'error',
      },
      {
        fetchImpl: request,
        maxAttempts: 1,
        read: async reply => {
          const valid = reply.status === 200 && reply.headers.get('content-type') === 'application/x-git-receive-pack-advertisement' && (await reply.text()).startsWith('001f# service=git-receive-pack\n0000');
          if (!reply.bodyUsed) await reply.body?.cancel();
          return { status: reply.status, valid };
        },
      }
    );
    if (response.valid) {
      console.log('Verified GitHub push service for ' + (installation ? 'installation' : 'user') + ' credential (metadata push ' + (push ?? 'absent') + ')');
      return;
    }
  } catch {
    throw new Error('GitHub push service probe interrupted or redirected');
  }
  if (response.status !== 200) throw new Error('GitHub push service denied or unavailable (HTTP ' + response.status + ')');
  throw new Error('Invalid GitHub push service advertisement');
}

export async function verifyTag(repository, tag, head, { allowMissing = false, list = ghList, api = ghApi } = {}) {
  const base = 'repos/' + repository;
  const refs = await list(base + '/git/matching-refs/tags/' + tag);
  if (refs.some(row => !row.ref?.startsWith('refs/tags/' + tag) || row.message || row.error || row.errors)) throw new Error('Invalid release tag inventory');
  const matches = refs.filter(row => row.ref === 'refs/tags/' + tag);
  if (!matches.length && allowMissing) return;
  if (matches.length !== 1) throw new Error('Missing or ambiguous release tag');
  const object = matches[0].object;
  if (!['tag', 'commit'].includes(object?.type) || !/^[a-f0-9]{40}$/u.test(object.sha)) throw new Error('Invalid release tag object');
  const commit = await api(base + '/commits/tags/' + tag);
  if (commit?.sha !== head || (object.type === 'commit' && object.sha !== head) || commit.message || commit.error || commit.errors) throw new Error('Release tag does not resolve to the version commit');
}
