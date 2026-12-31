import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, appendFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import process from 'node:process';
import console from 'node:console';
import { fileURLToPath } from 'node:url';
import { dependencies, indexPath, gitLabProject, validRepo } from './dependency-sources.mjs';

const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 20);
export function changedDependencies(index, inventory) {
  const changes = [];
  for (const key of new Set([...Object.keys(index), ...inventory.keys()])) {
    const [repo, ...versions] = index[key] || [];
    const actual = inventory.get(key);
    if (!actual || (repo !== null && !validRepo(repo) && !gitLabProject(repo)) || JSON.stringify(versions) !== JSON.stringify([...actual.keys()].sort())) changes.push(key);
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
  let stdout, failure;
  try {
    ({ stdout } = await promisify(execFile)('gh', args, { maxBuffer: 8388608 }));
  } catch (error) {
    // gh errors include raw response text. Only retain the status in public CI.
    failure = new Error('gh exited with ' + (Number.isInteger(error.code) ? error.code : 'unknown status'));
    stdout = error.stdout;
  }
  let response;
  if (stdout) {
    try {
      response = JSON.parse(stdout);
    } catch {
      failure = new Error('Invalid gh response');
    }
  }
  if (!response) throw new Error('GitHub metadata unavailable for ' + repos.length + ' dependencies', { cause: failure });
  const { data, errors } = response;
  if (!data || errors?.some(e => e.type !== 'NOT_FOUND')) throw new Error('Incomplete GitHub metadata for ' + repos.length + ' dependencies');
  return Object.fromEntries(repos.map((repo, i) => [repo, summarize(repo, data['r' + i], data['s' + i])]));
}
// GitLab has no sort by upvotes. Do not rank a partial issue list or
// forward a GitHub credential to the public project API.
async function gitLabSignals(project, get) {
  const endpoint = 'https://gitlab.com/api/v4/projects/' + encodeURIComponent(project);
  const signal = globalThis.AbortSignal.timeout(30000);
  async function read(path) {
    const response = await get(endpoint + path, { redirect: 'error', signal });
    if (!response.ok) throw new Error('GitLab metadata unavailable');
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('Invalid GitLab response');
    return { rows, next: response.headers.get('x-next-page') };
  }
  try {
    const releases = (await read('/releases?per_page=3')).rows.map(row => {
      if (!row?.tag_name || typeof row.tag_name !== 'string') throw new Error('Invalid release');
      return [row.tag_name, row.description ? hash(row.description) : null];
    });
    const tags = [];
    if (!releases.length) {
      for (const tag of (await read('/repository/tags?per_page=3')).rows) {
        if (!tag?.name || typeof tag.name !== 'string' || !/^[0-9a-f]{40,64}$/.test(tag.target)) throw new Error('Invalid tag');
        tags.push([tag.name, hash(JSON.stringify([tag.target, tag.message]))]);
      }
    }
    const seen = new Set();
    const items = [];
    for (let page = 1; page <= 6; page++) {
      const { rows, next } = await read('/issues?state=opened&order_by=created_at&sort=asc&per_page=100&page=' + page);
      // Some responses omit pagination headers. Probe one extra page if the last page was full.
      if (rows.length > 100 || (page === 6 && rows.length)) break;
      for (const issue of rows) {
        if (!Number.isSafeInteger(issue?.iid) || issue.iid < 1 || seen.has(issue.iid) || issue.confidential !== false || !Number.isSafeInteger(issue.upvotes) || issue.upvotes < 0 || typeof issue.title !== 'string') throw new Error('Incomplete issue evidence');
        seen.add(issue.iid);
        items.push(issue);
      }
      if (!next && rows.length < 100) {
        const issues = items
          .sort((a, b) => b.upvotes - a.upvotes || b.iid - a.iid)
          .slice(0, 5)
          .map(item => [item.iid, hash(JSON.stringify([item.title, item.description]))]);
        return { releases, tags, issues };
      }
      if (next && (next !== String(page + 1) || rows.length !== 100)) break;
    }
  } catch {
    // Keep the provider gap visible without publishing upstream response text.
    return { unavailable: true };
  }
  return { unavailable: true };
}
export async function signals(index, fetchPage = fetchGroup, get = globalThis.fetch) {
  const repos = [
    ...new Set(
      Object.values(index)
        .map(row => row[0])
        .filter(Boolean)
    ),
  ].sort();
  const result = {};
  const github = [];
  for (const repo of repos) {
    const project = gitLabProject(repo);
    if (project) result[repo] = await gitLabSignals(project, get);
    else github.push(repo);
  }
  for (let i = 0; i < github.length; i += 8) {
    const group = github.slice(i, i + 8);
    const page = await fetchPage(group);
    for (const name of group) result[name] = page[name] ?? { unavailable: true };
  }
  return Object.fromEntries(repos.map(repo => [repo, result[repo]]));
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
