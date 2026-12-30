import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, appendFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dependencies, indexPath, validRepo } from './dependency-sources.mjs';

const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 20);
export function changedDependencies(index, inventory) {
  const changes = [];
  for (const key of new Set([...Object.keys(index), ...inventory.keys()])) {
    const [repo, ...versions] = index[key] || [];
    const actual = inventory.get(key);
    if (!actual || (repo !== null && !validRepo(repo)) || JSON.stringify(versions) !== JSON.stringify([...actual.keys()].sort())) changes.push(key);
  }
  return changes;
}

// Bound both lists. Many upstreams publish several languages from one
// repository, so retain multiple releases and do not infer package currency.
export function queryFor(repos) {
  const selections = repos.map((repo, i) => {
    if (!validRepo(repo)) throw new Error('Invalid repository');
    const [owner, name] = repo.split('/');
    return 'r' + i + ':repository(owner:"' + owner + '",name:"' + name + '"){isPrivate releases(first:3,orderBy:{field:CREATED_AT,direction:DESC}){nodes{tagName description isDraft}}} s' + i + ':search(type:ISSUE,first:5,query:"repo:' + repo + ' is:public is:issue is:open sort:reactions-desc"){nodes{...on Issue {number title body repository{nameWithOwner}}}}';
  });
  return 'query { ' + selections.join(' ') + ' }';
}
export function summarize(repo, repository, search) {
  if (!repository || repository.isPrivate || !repository.releases?.nodes || !search?.nodes || repository.releases.nodes.includes(null) || search.nodes.includes(null)) return { unavailable: true };
  const releases = repository.releases.nodes.filter(item => !item.isDraft).map(({ tagName, description }) => [tagName, description ? hash(description) : null]);
  const issues = search.nodes.filter(item => item?.repository?.nameWithOwner?.toLowerCase() === repo.toLowerCase()).map(({ number, title, body }) => [number, hash(JSON.stringify([title, body]))]);
  return { releases, issues };
}

async function fetchGroup(repos) {
  // Public metadata only. GraphQL can return partial results with HTTP 200.
  const args = ['api', 'graphql', '--paginate', '-f', 'query=' + queryFor(repos)];
  let stdout;
  try {
    ({ stdout } = await promisify(execFile)('gh', args, { maxBuffer: 8388608 }));
  } catch (error) {
    if (!error.stdout) throw new Error('GitHub metadata unavailable for ' + repos.length + ' dependencies');
    stdout = error.stdout;
  }
  const { data, errors } = JSON.parse(stdout);
  if (!data || errors?.some(e => e.type !== 'NOT_FOUND')) throw new Error('Incomplete GitHub metadata for ' + repos.length + ' dependencies');
  return Object.fromEntries(repos.map((repo, i) => [repo, summarize(repo, data['r' + i], data['s' + i])]));
}
export async function signals(index, fetchPage = fetchGroup) {
  const repos = [
    ...new Set(
      Object.values(index)
        .map(row => row[0])
        .filter(Boolean)
    ),
  ].sort();
  const result = {};
  for (let i = 0; i < repos.length; i += 8) {
    const group = repos.slice(i, i + 8);
    const page = await fetchPage(group);
    for (const name of group) result[name] = page[name] ?? { unavailable: true };
  }
  return result;
}
// GitHub does not guarantee stable ordering among issues tied on reactions.
// Keep the original rankings in the report but compare by identity.
function comparable(row) {
  return JSON.stringify(row?.issues ? { ...row, issues: [...row.issues].sort(([a], [b]) => a - b) } : row);
}
export function compare(previous, current) {
  const delta = {};
  for (const repo of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    const before = previous[repo],
      after = current[repo];
    if (comparable(before) !== comparable(after) || after?.unavailable) delta[repo] = { before, after };
  }
  return delta;
}
export const baseline = 'docs/case-studies/issue-4461/upstream-signals.json';
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const index = JSON.parse(await readFile(indexPath, 'utf8'));
  const changes = changedDependencies(index, await dependencies());
  if (changes.length) throw new Error('Check dependency applicability and refresh the owner index for ' + changes.join(', '));
  if (process.argv.includes('--live')) {
    const current = await signals(index);
    if (process.argv.includes('--snapshot')) console.log(JSON.stringify(current, null, 2));
    else {
      const previous = JSON.parse(await readFile(baseline, 'utf8'));
      const delta = compare(previous, current);
      const missing = Object.values(current).filter(row => row.unavailable).length;
      const summary = Object.keys(current).length + ' sources, ' + Object.keys(delta).length + ' changed or unavailable, ' + missing + ' unavailable. See the upstream report for review.';
      console.error(summary);
      if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
      console.log(JSON.stringify({ delta, unmapped: Object.keys(index).filter(name => !index[name][0]) }, null, 2));
    }
  }
}
