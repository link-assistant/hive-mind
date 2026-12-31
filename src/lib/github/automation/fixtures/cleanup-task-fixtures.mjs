/**
 * Close stale task fixtures before removing their owned branches.
 *
 * Issue #2625: a repository ruleset with a `deletion` rule on every branch
 * made each DELETE answer HTTP 422 "Repository rule violations found", so the
 * daily cleanup failed every day while doing exactly what the policy allows.
 * Branches a rule protects are now detected before deletion, reported once as
 * retained, and fatal only when deletion is required outside dry runs. Any other failure is still fatal.
 *
 * Issue #4025: the job was then cancelled every day by its 15-minute timeout.
 * Retained branches are never removed, so the work grew with every E2E run.
 * By the last successful run (14m15s, 1138 retained branches) the script made
 * about 3,400 sequential API calls: one commit lookup per fixture branch, plus
 * a rules lookup and a ruleset lookup per owned branch. It printed nothing
 * until the end, so the cancelled runs showed no output at all. Now:
 *
 * - commit dates come from GraphQL, 100 branches per request;
 * - a deletion ruleset that covers every branch is detected once, and a
 *   ruleset is never read twice;
 * - progress is logged, and CLEANUP_VERBOSE=true logs every API call;
 * - a time budget stops the run cleanly before the job timeout, leaving the
 *   rest for the next day.
 */

import { removeFixtureRef } from './pages.mjs';

/** The answer GitHub gives when a ruleset forbids deleting the branch. */
export const isBranchDeletionRuleViolation = message => /\bHTTP 422\b/i.test(message) && /Repository rule violations found/i.test(message) && /Cannot delete this branch/i.test(message);

export const FIXTURE_BRANCH_PATTERN = /^e2e\/(hello-world|integration)\//;

/** Read a ruleset once per run; concurrent readers share the request. */
const readRuleset = (repository, id, { api, rulesets }) => {
  if (!rulesets) return api(`repos/${repository}/rulesets/${id}`);
  if (!rulesets.has(id)) rulesets.set(id, api(`repos/${repository}/rulesets/${id}`));
  return rulesets.get(id);
};

/**
 * Ask the rules API whether an active rule forbids deleting the branch for this
 * token. Unknown answers return false, so the DELETE is still attempted and its
 * own error is classified. Pass the same `rulesets` Map for every branch so
 * each ruleset is fetched once.
 */
export async function isBranchDeletionForbidden(repository, branch, { api, rulesets }) {
  let rules;
  try {
    rules = await api(`repos/${repository}/rules/branches/${branch}`);
  } catch {
    return false;
  }
  const deletionRules = Array.isArray(rules) ? rules.filter(rule => rule?.type === 'deletion') : [];
  if (deletionRules.length === 0) return false;
  for (const rule of deletionRules) {
    // Organization rulesets are not readable through the repository endpoint;
    // without proof of a bypass the rule applies.
    if (rule.ruleset_source_type !== 'Repository' || !rule.ruleset_id) return true;
    try {
      const ruleset = await readRuleset(repository, rule.ruleset_id, { api, rulesets });
      if (ruleset?.current_user_can_bypass !== 'always') return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Find an active repository ruleset that forbids deleting *every* branch for
 * this token: a `deletion` rule, `~ALL` included, nothing excluded, no other
 * condition and no bypass. When one exists no per-branch lookup can change the
 * answer, so the cleanup skips them. Anything less certain returns null and
 * the per-branch check runs as before.
 */
export async function findBlanketDeletionRuleset(repository, { api, list, rulesets }) {
  let summaries;
  try {
    summaries = await list(`repos/${repository}/rulesets?per_page=100`);
  } catch {
    return null;
  }
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    if (summary?.target !== 'branch' || summary?.enforcement !== 'active' || summary?.source_type !== 'Repository' || !summary?.id) continue;
    let ruleset;
    try {
      ruleset = await readRuleset(repository, summary.id, { api, rulesets });
    } catch {
      continue;
    }
    const conditions = ruleset?.conditions ?? {};
    const refName = conditions.ref_name ?? {};
    const coversEveryBranch = Object.keys(conditions).every(key => key === 'ref_name') && Array.isArray(refName.include) && refName.include.includes('~ALL') && (refName.exclude ?? []).length === 0;
    const forbidsDeletion = Array.isArray(ruleset?.rules) && ruleset.rules.some(rule => rule?.type === 'deletion');
    if (ruleset?.enforcement === 'active' && coversEveryBranch && forbidsDeletion && ruleset.current_user_can_bypass !== 'always') return ruleset;
  }
  return null;
}

const FIXTURE_DATES_QUERY = `query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    refs(refPrefix: "refs/heads/", query: "e2e/", first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { name target { ... on Commit { committedDate oid } } }
    }
  }
}`;

/** Fixture branch name -> committer date, 100 branches per GraphQL request. */
export async function listFixtureBranchDates(repository, { graphql, tips = new Map() }) {
  const [owner, name] = repository.split('/');
  const dates = new Map();
  const seen = new Set();
  let cursor = null;
  for (;;) {
    const response = await graphql(FIXTURE_DATES_QUERY, { owner, name, cursor });
    const refs = response?.data?.repository?.refs;
    if (response?.errors?.length || !Array.isArray(refs?.nodes) || typeof refs.pageInfo?.hasNextPage !== 'boolean') throw new Error('unexpected GraphQL answer for fixture branches');
    for (const node of refs.nodes) {
      if (typeof node?.name !== 'string' || !node.name) throw new Error('Missing GraphQL branch name');
      if (!FIXTURE_BRANCH_PATTERN.test(node.name)) continue;
      if (!Number.isFinite(Date.parse(node.target?.committedDate))) throw new Error('Missing GraphQL fixture commit date');
      if (dates.has(node.name)) throw new Error('Duplicate GraphQL fixture branch');
      if (!/^[a-f0-9]{40}$/.test(node.target?.oid)) throw new Error('Missing GraphQL fixture commit ID');
      tips.set(node.name, node.target.oid);
      dates.set(node.name, node.target.committedDate);
    }
    if (!refs.pageInfo.hasNextPage) break;
    cursor = refs.pageInfo.endCursor;
    if (!cursor || seen.has(cursor)) throw new Error('Missing or repeated GraphQL fixture cursor');
    seen.add(cursor);
  }
  return dates;
}

/** One line per run, instead of one annotation per retained branch. */
export const describeRetainedBranches = branches => {
  const shown = branches.slice(0, 5).join(', ');
  const more = branches.length > 5 ? ` and ${branches.length - 5} more` : '';
  return `${branches.length} fixture branch(es) retained by a repository rule that prohibits deletion (${shown}${more}). A repository administrator must grant a ruleset exclusion, or a bypass for the cleanup token, scoped to disposable branches. Then rerun cleanup.`;
};

/**
 * @param {object} options
 * @param {(query: string, variables: object) => Promise<object>} [options.graphql]
 *   Bulk commit-date lookup. Without it (or when it fails) each fixture
 *   branch's commit is read over REST, as before issue #4025.
 * @param {number} [options.deadline] Epoch ms. Work still pending then is
 *   left for the next run instead of being killed by the job timeout.
 * @param {boolean} [options.verbose] Log every API call and its duration.
 */
export async function cleanupStaleFixtures({ repository, api, list, graphql, dryRun = false, requireBranchDeletion = false, maxAgeHours = 24, now = Date.now(), clock = Date.now, deadline = Infinity, verbose = false, log = console.log, warn = console.warn, appendSummary = () => {} }) {
  if (!Number.isFinite(maxAgeHours) || maxAgeHours < 0 || !Number.isFinite(now) || (deadline !== Infinity && !Number.isFinite(deadline))) throw new Error('Invalid fixture age or deadline');
  const expected = new Map();
  const cutoff = now - maxAgeHours * 3600_000;
  const stale = date => {
    const time = Date.parse(date);
    if (!Number.isFinite(time)) throw new Error('Invalid fixture timestamp');
    return time < cutoff;
  };
  const errors = [];
  const report = (level, title, message) => warn(`::${level} title=${title}::${message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`);
  const retainedBranches = [];
  const startedAt = clock();
  const elapsed = () => `${Math.round((clock() - startedAt) / 1000)}s`;
  const outOfTime = () => clock() >= deadline;
  if (verbose) {
    const trace =
      (kind, fn) =>
      async (...args) => {
        const begin = clock();
        try {
          return await fn(...args);
        } finally {
          log(`[verbose] ${kind} ${kind === 'graphql' ? JSON.stringify(args[1]) : `${args[1]?.method ?? 'GET'} ${args[0]}`} ${clock() - begin}ms`);
        }
      };
    api = trace('api', api);
    list = trace('list', list);
    if (graphql) graphql = trace('graphql', graphql);
  }
  const mutate = async (endpoint, options) => {
    log(`${dryRun ? 'Would' : 'Will'} ${options.method} ${endpoint}`);
    if (dryRun) return true;
    try {
      if (options.method === 'DELETE') {
        const branch = endpoint.slice(`repos/${repository}/git/refs/heads/`.length);
        await removeFixtureRef(api, 'repos/' + repository, branch, expected.get(branch));
      } else {
        const receipt = await api(endpoint, options);
        if (receipt?.state !== 'closed' || receipt.number !== Number(endpoint.split('/').at(-1))) throw new Error('Unverified fixture closure');
      }
      return true;
    } catch (error) {
      if (options.method === 'DELETE' && isBranchDeletionRuleViolation(error.message)) {
        retainedBranches.push(endpoint.slice(`repos/${repository}/git/refs/heads/`.length));
        return;
      }
      const message = `${endpoint}: ${error.message}`;
      errors.push(message);
      report('error', 'Fixture cleanup failed', message);
    }
  };

  let dates = null;
  if (graphql) {
    try {
      dates = await listFixtureBranchDates(repository, { graphql, tips: expected });
    } catch (error) {
      expected.clear();
      log(`GraphQL commit-date lookup failed, reading each branch over REST instead: ${error.message}`);
    }
  }
  let branches;
  const owned = [];
  let incomplete = false;
  if (dates) {
    for (const [name, date] of dates) if (stale(date)) owned.push(name);
    log(`Fixture branches: ${dates.size}, stale: ${owned.length} (${elapsed()})`);
  } else {
    branches = await list(`repos/${repository}/branches?per_page=100`);
    const fixtures = branches.filter(branch => FIXTURE_BRANCH_PATTERN.test(branch.name));
    for (const [index, branch] of fixtures.entries()) {
      if (outOfTime()) {
        incomplete = true;
        break;
      }
      if (expected.has(branch.name)) throw new Error('Duplicate REST fixture branch');
      expected.set(branch.name, branch.commit.sha);
      const commit = await api(`repos/${repository}/commits/${branch.commit.sha}`);
      if (stale(commit.commit.committer.date)) owned.push(branch.name);
      if ((index + 1) % 100 === 0) log(`Checked ${index + 1}/${fixtures.length} fixture branch dates (${elapsed()})`);
    }
    log(`Fixture branches: ${fixtures.length}, stale: ${owned.length} (${elapsed()})`);
  }

  const staleFixtures = new Set(owned);
  let staleFixtureCount = owned.length;
  if (!outOfTime()) {
    const pulls = await list(`repos/${repository}/pulls?state=all&per_page=100`);
    log(`Pull requests scanned: ${pulls.length} (${elapsed()})`);
    // Match only the original fixture set. Adding PR heads to that set
    // would turn unrelated PRs into fixtures depending on pagination order.
    const inUse = new Set();
    const heads = new Set();
    let tips;
    for (const pr of pulls) {
      if (outOfTime()) {
        incomplete = true;
        break;
      }
      const local = pr.head.repo?.full_name === repository;
      const head = pr.head.ref;
      if (!staleFixtures.has(pr.base.ref) && !(local && staleFixtures.has(head))) {
        if (pr.state === 'open') {
          inUse.add(pr.base.ref);
          if (local) inUse.add(head);
        }
        continue;
      }
      if (pr.state === 'open' && !(await mutate(`repos/${repository}/pulls/${pr.number}`, { method: 'PATCH', body: { state: 'closed' } }))) {
        inUse.add(pr.base.ref);
        if (local) inUse.add(head);
        continue;
      }
      if (!local || !/^issue-\d+-[a-zA-Z0-9-]+$/.test(head)) continue;
      // A closed PR can refer to a deleted or subsequently reused name.
      if (pr.state === 'closed') {
        branches ??= await list(`repos/${repository}/branches?per_page=100`);
        tips ??= new Map(branches.map(branch => [branch.name, branch.commit.sha]));
        if (!pr.head.sha || tips.get(head) !== pr.head.sha) continue;
      }
      if (expected.has(head) && expected.get(head) !== pr.head.sha) inUse.add(head);
      expected.set(head, pr.head.sha);
      heads.add(head);
    }
    for (let i = owned.length - 1; i >= 0; i--) if (inUse.has(owned[i])) owned.splice(i, 1);
    staleFixtureCount = owned.length;
    for (const head of heads) if (!inUse.has(head)) owned.push(head);
  } else incomplete = true;
  if (!outOfTime()) {
    for (const issue of await list(`repos/${repository}/issues?state=open&labels=e2e-task&per_page=100`)) {
      if (outOfTime()) {
        incomplete = true;
        break;
      }
      if (!issue.pull_request && stale(issue.created_at)) await mutate(`repos/${repository}/issues/${issue.number}`, { method: 'PATCH', body: { state: 'closed' } });
    }
  } else incomplete = true;

  const rulesets = new Map();
  const blanket = owned.length && !outOfTime() ? await findBlanketDeletionRuleset(repository, { api, list, rulesets }) : null;
  if (blanket) {
    // Every owned branch is protected; a rules lookup or DELETE per branch
    // would only confirm that, at two API calls a branch.
    log(`Ruleset ${blanket.id} (${blanket.name}) forbids deleting every branch; no fixture branch can be deleted (${elapsed()})`);
    retainedBranches.push(...owned.slice().reverse());
  } else {
    let checked = 0;
    for (const branch of owned.slice().reverse()) {
      if (outOfTime()) {
        incomplete = true;
        break;
      }
      if (await isBranchDeletionForbidden(repository, branch, { api, rulesets })) retainedBranches.push(branch);
      else await mutate(`repos/${repository}/git/refs/heads/${branch}`, { method: 'DELETE' });
      if (++checked % 100 === 0) log(`Processed ${checked}/${owned.length} stale branches (${elapsed()})`);
    }
  }
  // Issue #4029: "stale: 1108" followed by "Stale fixture branches: 1380" read
  // as a miscount; the difference is pull request heads based on a fixture.
  log(`Stale fixture branches: ${owned.length} (${staleFixtureCount} e2e/ fixtures, ${owned.length - staleFixtureCount} pull request heads based on them) (${elapsed()})`);
  const required = requireBranchDeletion && !dryRun;
  if (retainedBranches.length) {
    const message = describeRetainedBranches(retainedBranches) + (blanket ? ` See https://github.com/${repository}/settings/rules/${blanket.id}.` : '');
    if (required) errors.push(message);
    report(required ? 'error' : dryRun ? 'notice' : 'warning', 'Fixture branches retained', message);
    appendSummary(`${message}\n\n`);
  }
  if (incomplete) {
    const message = `Cleanup stopped at its time budget after ${elapsed()}; the remaining fixtures are handled by the next run.`;
    if (required) errors.push(message);
    report(required ? 'error' : 'warning', 'Cleanup incomplete', message);
    appendSummary(`${message}\n\n`);
  }
  return { owned, errors, retainedBranches, incomplete };
}
