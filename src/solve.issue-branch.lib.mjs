import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { githubLimits } from './config.lib.mjs';
import { setActiveDevelopmentLogFinalizer } from './development-log.finalize.lib.mjs';
import { extractIssueBranchNumber, issueBranchName, matchesIssuePattern } from './issue-branch-name.lib.mjs';
import { QUIET_PROBE } from './quiet-probe.lib.mjs';
import { EXIT_CODE_SOLVE_ISSUE_BRANCH_OCCUPIED } from './solve.exit-codes.lib.mjs';

export async function exitForOccupiedIssueBranch({ safeExit, pullRequest, branch, retired }) {
  const reason = retired ? `Pull request #${retired.number} for ${branch} closed during setup. Retry to select a branch.` : pullRequest ? `Issue branch is occupied by open pull request #${pullRequest.number} (${pullRequest.url})` : `The remote state of ${branch} changed during setup. Retry to select its branch or pull request.`;
  // The exit hook can publish logs even before a tool session has started.
  setActiveDevelopmentLogFinalizer(null);
  await safeExit(retired ? 1 : EXIT_CODE_SOLVE_ISSUE_BRANCH_OCCUPIED, reason, { skipPreExit: true, warning: !retired });
}

const sameRepository = (a, b) => a?.toLowerCase() === b.toLowerCase();
const headFields = '{number,state,url:.html_url,branch:.head.ref,repository:.head.repo.full_name}';
const QUERY_TIMEOUT_MS = 60_000;

function commandFailure(result, operation) {
  return new Error(`Could not ${operation}: ${result.stderr?.toString().trim() || `gh exited ${result.code}`}`);
}

function readRows(result, operation) {
  if (result.code !== 0) throw commandFailure(result, operation);
  const rows = result.stdout
    .toString()
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
  if (rows.some(row => !Number.isSafeInteger(row?.number) || !['open', 'closed'].includes(row.state) || typeof row.branch !== 'string')) throw new Error(`Invalid GitHub response while attempting to ${operation}`);
  return rows;
}

export async function listOpenIssuePullRequests({ $, repository, issueNumber }) {
  const endpoint = `repos/${repository}/pulls?state=open&per_page=100`;
  const prefix = JSON.stringify(`^${issueBranchName(issueNumber)}(-|$)`);
  const projection = `.[] | select(.head.ref | test(${prefix}; "i")) | ${headFields} | @json`;
  const rows = readRows(await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(QUERY_TIMEOUT_MS) })`gh api ${endpoint} --paginate --jq ${projection}`, `list open issue pull requests in ${repository}`);
  return rows.filter(pr => pr.state === 'open' && extractIssueBranchNumber(pr.branch) === String(issueNumber));
}

export async function listIssueBranchPullRequests({ $, repository, headRepository, branch }) {
  const endpoint = `repos/${repository}/pulls?state=all&per_page=100&head=${encodeURIComponent(`${headRepository.split('/')[0]}:${branch}`)}`;
  const projection = `.[] | ${headFields} | @json`;
  const prs = readRows(await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(QUERY_TIMEOUT_MS) })`gh api ${endpoint} --paginate --jq ${projection}`, `verify pull request history for ${headRepository}:${branch}`);
  return prs.filter(pr => pr.branch === branch && sameRepository(pr.repository, headRepository));
}

function parseRefResponse(result) {
  const output = result.stdout.toString();
  const separator = /\r?\n\r?\n/.exec(output);
  if (!separator) throw new Error('Missing headers in the GitHub branch response');
  const headers = output.slice(0, separator.index);
  return {
    etag: headers.match(/^etag:[ \t]*([^\r\n]+)/im)?.[1],
    nextPage: /^link:.*rel="next"/im.test(headers),
    body: output.slice(separator.index + separator[0].length),
  };
}

async function writeRefCache(path, data) {
  const temp = `${path}.${randomUUID()}`;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify(data), { mode: 0o600 });
    await rename(temp, path);
  } catch {
    // A read-only or unavailable cache still permits fresh discovery.
    await rm(temp, { force: true }).catch(() => {});
  }
}

export async function listIssueBranches({ $, repository, issueNumber, cacheDir = join(process.env.HIVE_MIND_STATE_DIR || join(homedir(), '.hive-mind'), 'issue-refs') }) {
  const canonical = issueBranchName(issueNumber);
  const endpoint = `repos/${repository}/git/matching-refs/heads/${canonical}`;
  const key = createHash('sha256').update(endpoint.toLowerCase()).digest('hex');
  const path = cacheDir && join(cacheDir, `${key}.json`);
  const cached =
    path &&
    (await readFile(path, 'utf8')
      .then(JSON.parse)
      .catch(() => null));
  const probe = $({ ...QUIET_PROBE, signal: AbortSignal.timeout(QUERY_TIMEOUT_MS) });
  const conditional = /^W\/"[a-f\d]+"$|^"[a-f\d]+"$/i.test(cached?.etag) && Array.isArray(cached.branches);
  const result = conditional ? await probe`gh api ${endpoint} --include --header ${`If-None-Match: ${cached.etag}`}` : await probe`gh api ${endpoint} --include`;
  if (conditional && /^HTTP\/\S+ 304\b/.test(result.stdout.toString())) {
    return cached.branches.filter(branch => matchesIssuePattern(branch, issueNumber));
  }
  if (result.code !== 0) {
    if (/^HTTP\/\S+ 409\b/.test(result.stdout.toString()) && /git repository is empty/i.test(result.stdout.toString())) return [];
    throw commandFailure(result, `list issue branches in ${repository}`);
  }
  const { etag, nextPage, body } = parseRefResponse(result);
  let refs = JSON.parse(body);
  if (nextPage) {
    const pages = await probe`gh api ${endpoint} --paginate --slurp`;
    if (pages.code !== 0) throw commandFailure(pages, `paginate issue branches in ${repository}`);
    refs = JSON.parse(pages.stdout.toString()).flat();
  }
  const branches = refs.map(ref => ref.ref.slice('refs/heads/'.length)).filter(branch => matchesIssuePattern(branch, issueNumber));
  if (path && etag && !nextPage) await writeRefCache(path, { etag, branches });
  return branches;
}

/** Choose a stable name so concurrent sessions also converge after a retired branch. */
function nextIssueBranch(canonical, retired) {
  const suffix = createHash('sha256').update(retired).digest('hex').slice(0, 12);
  return `${canonical}-${suffix}`;
}

export async function selectIssueBranch({ issueNumber, headRepository, branches, openPullRequests, getHistory, log }) {
  const canonical = issueBranchName(issueNumber);
  const open = openPullRequests.filter(pr => pr.state === 'open' && pr.repository && extractIssueBranchNumber(pr.branch) === String(issueNumber)).sort((a, b) => Number(b.branch === canonical) - Number(a.branch === canonical) || Number(sameRepository(b.repository, headRepository)) - Number(sameRepository(a.repository, headRepository)) || a.number - b.number)[0];
  if (open) return { branch: open.branch, pullRequest: open };

  const existing = new Set(branches);
  const retired = new Set();
  const inspect = async branch => {
    const history = await getHistory(branch);
    const pullRequest = history.find(pr => pr.state === 'open');
    if (pullRequest) return { branch, pullRequest };
    if (history.length) retired.add(branch);
    await log?.(`   ${headRepository}:${branch} has ${history.length ? `closed pull request history (#${history[0].number})` : 'no pull request history'}`, { verbose: true });
    if (!history.length && existing.has(branch)) return { branch, pullRequest: null };
    return null;
  };

  // Check canonical history even if GitHub auto-deleted the ref.
  const canonicalChoice = await inspect(canonical);
  if (canonicalChoice) return canonicalChoice;
  for (const branch of [...existing].filter(branch => branch !== canonical).sort()) {
    const choice = await inspect(branch);
    if (choice) return choice;
  }
  let branch = canonical;
  while (retired.has(branch)) {
    branch = nextIssueBranch(canonical, branch);
    if (!retired.has(branch)) {
      const choice = await inspect(branch);
      if (choice) return choice;
    }
  }
  return { branch, newBranch: true };
}

export async function checkIssueBranchBeforeOpeningPullRequest({ $, repository, headRepository, branch }) {
  const history = await listIssueBranchPullRequests({ $, repository, headRepository, branch });
  const open = history.find(pr => pr.state === 'open');
  return open ? { occupiedPr: open } : history.length ? { retiredPr: history[0] } : null;
}

export async function pushInitialIssueBranch({ $, tempDir, branchName, expectedHead = '' }) {
  const git = $({ cwd: tempDir, signal: AbortSignal.timeout(githubLimits.execTimeoutMs) });
  if (expectedHead) {
    const ancestor = await git`git merge-base --is-ancestor ${expectedHead} HEAD`;
    if (ancestor.code !== 0) throw new Error(`The bootstrap commit would not fast-forward ${branchName}`);
  }
  const ref = `refs/heads/${branchName}`;
  // The lease protects a new ref or the exact orphan tip inspected before seeding it.
  const pushResult = await git`git push --porcelain -u ${`--force-with-lease=${ref}:${expectedHead}`} origin ${`HEAD:${ref}`} 2>&1`;
  // Git can report success without checking the lease if the remote already has the same commit.
  if (pushResult.code === 0) return { pushResult, branchClaimed: /^=\t/m.test(pushResult.stdout.toString()) };
  const current = await $({ cwd: tempDir, ...QUIET_PROBE, signal: AbortSignal.timeout(QUERY_TIMEOUT_MS) })`git ls-remote --exit-code --heads origin ${ref}`;
  const currentHead = current.code === 0 ? current.stdout.toString().split('\t')[0] : '';
  return { pushResult, branchClaimed: [0, 2].includes(current.code) && currentHead !== expectedHead };
}
