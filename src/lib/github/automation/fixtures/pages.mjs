import { gh, ghList, listRecords } from '../actions.mjs';

// Filter each page in gh, before it is buffered by Node. A full pull list
// includes bodies and repository objects large enough to exceed maxBuffer.
const selection = {
  pulls: '{number,state,base:{ref:.base.ref},head:{ref:.head.ref,sha:.head.sha,repo:{full_name:.head.repo.full_name}}}',
  branches: '{name,commit:{sha:.commit.sha}}',
  issues: '{number,created_at,pull_request:(.pull_request!=null)}',
};
function valid(kind, item) {
  if (kind === 'branches') return item.name && item.commit?.sha;
  if (!Number.isSafeInteger(item.number) || item.number < 1) return false;
  if (kind === 'issues') return item.created_at && typeof item.pull_request === 'boolean';
  return ['open', 'closed'].includes(item.state) && item.base?.ref && item.head?.ref && item.head?.sha;
}
export async function fixtureList(endpoint, run = gh) {
  const kind = endpoint.match(/\/(pulls|branches|issues)\?/)?.[1];
  if (!kind) return ghList(endpoint);
  const filter = 'if type=="array" then map(' + selection[kind] + ') else null end|@json';
  const output = await run(['api', endpoint, '--paginate', '--jq', filter]);
  const pages = output
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
  const records = listRecords(pages);
  const identities = records.map(item => (kind === 'branches' ? item.name : item.number));
  if (new Set(identities).size !== records.length || !records.every(item => valid(kind, item))) throw new Error('Incomplete fixture ' + kind + ' response');
  return records;
}

// A 404 on a delete can also mean missing access. A successful paged read
// of matching refs distinguishes absence from an unreadable repository.
async function fixtureTip(api, root, branch) {
  const pages = await api(root + '/git/matching-refs/heads/' + branch, { method: 'GET', paginate: true });
  const prefix = 'refs/heads/' + branch;
  const refs = listRecords(pages);
  if (refs.some(row => !row.ref?.startsWith(prefix) || !/^[a-f0-9]{40}$/.test(row.object?.sha))) throw new Error('Invalid fixture reference inventory');
  const matches = refs.filter(row => row.ref === prefix);
  if (matches.length > 1) throw new Error('Duplicate fixture reference');
  return matches[0]?.object.sha;
}

export async function removeFixtureRef(api, root, branch, expected) {
  if (!/^[a-f0-9]{40}$/.test(expected) || !/^[a-zA-Z0-9_+./-]+$/.test(branch) || branch.includes('..')) throw new Error('Unverified fixture branch');
  const current = await fixtureTip(api, root, branch);
  if (!current) return;
  if (current !== expected) throw new Error('Fixture branch changed before cleanup');
  let failure;
  try {
    await api(root + '/git/refs/heads/' + branch, { method: 'DELETE' });
  } catch (error) {
    failure = error;
  }
  if (await fixtureTip(api, root, branch)) throw failure ?? new Error('Fixture branch still exists after cleanup');
}
