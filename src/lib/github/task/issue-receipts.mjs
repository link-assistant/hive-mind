import { currentHost, withTarget } from '../../git-hosting/context.mjs';
import { parseUrl } from '../../git-hosting/urls.mjs';
import { validPath } from '../../git-hosting/hosts.mjs';
import { confirmedCommand } from '../../runtime/exec-receipt.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';

function matchesProject(parsed, repository) {
  const slug = parsed.owner + '/' + parsed.repo;
  const same = currentHost().name === 'github' ? slug.toLowerCase() === repository.fullName.toLowerCase() : slug === repository.fullName;
  return same && (parsed.provider || 'github') === currentHost().name;
}

export function withRepository(repository, action) {
  return withTarget(repository.url, () => {
    const slug = repository.fullName;
    const parsed = repository.url && parseUrl(repository.url);
    if (!validPath(slug) || !slug.includes('/') || (currentHost().name !== 'gitlab' && slug.split('/').length !== 2) || (parsed && (!parsed.valid || !['repo', 'issue'].includes(parsed.type) || !matchesProject(parsed, repository))) || ((repository.owner || repository.repo) && slug !== repository.owner + '/' + repository.repo)) throw new Error('Task repository identity mismatch');
    return action();
  });
}

export function parseCreatedTaskIssueOutput(output, repository, number) {
  const raw = String(output ?? '').trim();
  const parsed = parseUrl(raw, { recover: false });
  const url = parsed.canonical;
  const slug = parsed.provider === 'bitbucket' && raw.startsWith(url + '/') && /^[\w.-]+$/.test(raw.slice(url.length + 1));
  const workItem = parsed.provider === 'gitlab' && raw === url?.replace('/-/issues/', '/-/work_items/');
  if (!parsed.valid || parsed.type !== 'issue' || !Number.isSafeInteger(parsed.number) || parsed.number < 1 || (raw !== url && !slug && !workItem) || (repository && !matchesProject(parsed, repository)) || (number !== undefined && number !== parsed.number)) throw new Error('Invalid task issue URL receipt or repository identity');
  return { owner: parsed.owner, repo: parsed.repo, number: parsed.number, url };
}

// execFile exceptions may contain the command line, including private text.
export function taskCommandFailure(error) {
  return { code: error?.code || 1, signal: error?.signal, stderr: error?.stderr };
}

export async function readIssueJson(run, args) {
  let result;
  try {
    result = await run('gh', args);
  } catch (error) {
    result = taskCommandFailure(error);
  }
  if (!confirmedCommand(result)) throw new Error(diagnoseFailure('Issue lookup', result).message);
  try {
    return JSON.parse(result.stdout);
  } catch {
    // A SyntaxError can include a fragment of an issue body.
    throw new Error('Invalid issue lookup response');
  }
}

// A positive match on page one is insufficient if another page contains
// the same identity or a second possible receipt for an uncertain create.
export function issueRows(repository, pages, state) {
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) throw new Error('Incomplete issue lookup pages');
  const seen = new Set();
  const rows = [];
  for (const page of pages)
    for (const item of page) {
      if (!Number.isSafeInteger(item?.number) || item.number < 1 || seen.has(item.number)) throw new Error('Invalid issue lookup identity');
      seen.add(item.number);
      if (item.pull_request) {
        const pr = parseUrl(item.html_url);
        if (!pr.valid || pr.type !== 'pull' || pr.number !== item.number || !matchesProject(pr, repository)) throw new Error('Invalid pull request in issue lookup');
        continue;
      }
      if (typeof item.title !== 'string' || (state === 'open' && item.state !== 'open') || (item.body != null && typeof item.body !== 'string')) throw new Error('Incomplete issue lookup record');
      const issue = parseCreatedTaskIssueOutput(item.html_url, repository, item.number);
      rows.push({ issue, item });
    }
  return rows;
}

export async function listIssueRows({ repository, run, state, perPage, threshold }) {
  const since = threshold == null ? '' : '&since=' + encodeURIComponent(new Date(threshold).toISOString());
  const path = `repos/${repository.fullName}/issues?state=${state}&sort=created&direction=desc&per_page=${perPage}${since}`;
  const pages = await readIssueJson(run, ['api', path, '--paginate', '--slurp']);
  return issueRows(repository, pages, state);
}
