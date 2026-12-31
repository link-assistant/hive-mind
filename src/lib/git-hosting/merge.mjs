import { web } from './records.mjs';

// Read the native response. Display records can synthesize a URL, a local
// number, and a closed state even when those fields are absent.
function mergeIdentity(provider, row, target, merged) {
  const { gl, bb } = provider;
  const number = gl ? row?.iid : bb ? row?.id : row?.number;
  const sha = gl ? row?.sha : bb ? row?.source?.commit?.hash : row?.head?.sha;
  const head = gl ? row?.source_branch : bb ? row?.source?.branch?.name : row?.head?.ref;
  const base = gl ? row?.target_branch : bb ? row?.destination?.branch?.name : row?.base?.ref;
  const expectedState = gl ? (merged ? 'merged' : 'opened') : bb ? (merged ? 'MERGED' : 'OPEN') : merged ? 'closed' : 'open';
  const url = provider.buildUrl(target);
  if (number !== Number(target.number) || typeof web(row) !== 'string' || web(row).toLowerCase() !== url.toLowerCase() || row.state !== expectedState || (!gl && !bb && row.merged !== merged)) return null;
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) || typeof base !== 'string' || !base.trim() || typeof head !== 'string' || !head.trim()) return null;
  return { sha, base, head };
}

export async function mergeVerifiedPull(provider, target) {
  const { gl, bb, client } = provider;
  const { method, deleteBranch } = target;
  const route = provider.route(target);
  const before = mergeIdentity(provider, await client.request(route), target, false);
  if (!before || (target.sha !== undefined && before.sha !== target.sha)) throw new Error('Pull request head changed or target could not be verified');
  const { sha } = before;
  // Bitbucket has no match-head parameter. Detect changes on readback.
  const body = gl ? { sha, squash: method === 'squash', should_remove_source_branch: deleteBranch } : bb ? { merge_strategy: method === 'merge' ? 'merge_commit' : method, close_source_branch: deleteBranch } : { sha, merge_method: method };
  let result, failure;
  try {
    result = await client.request(route + '/merge', { method: bb ? 'POST' : 'PUT', body });
  } catch (error) {
    failure = error;
  }
  const matches = identity => identity?.sha === sha && identity.head === before.head && identity.base === before.base;
  const observed = await client.request(route);
  if (!matches(mergeIdentity(provider, observed, target, true))) throw failure ?? new Error('Merge has not been confirmed on the requested head and base');
  const acknowledged = gl || bb ? matches(mergeIdentity(provider, result, target, true)) : result?.merged === true && typeof result.sha === 'string' && /^[a-f0-9]{40}$/.test(result.sha);
  if (!acknowledged) provider.client.trace?.('Merge observed on readback without a matching acknowledgement');
  return { ...(acknowledged ? result : observed), merged: true, acknowledged };
}
