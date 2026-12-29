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
  if (!Number.isSafeInteger(item.number)) return false;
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
  if (!records.every(item => valid(kind, item))) throw new Error('Incomplete fixture ' + kind + ' response');
  return records;
}
