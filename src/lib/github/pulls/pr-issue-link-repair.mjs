import { getProvider } from '../../git-hosting/index.mjs';
import { repairHistory } from '../../git-hosting/reviews.mjs';
import { currentHost, conversationPath } from '../../git-hosting/context.mjs';
/** Repair every required issue link after each AI working session. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeDeferrals, ghJson, ghPaginated, verifiedLinkResult, fetchPullRequestIssueScope, primaryScope, isSameRepository, issueKey, missingIssueLinks, runLinkGh, splitPullRequestScope, splitRepairBlock } from '../issues/issue-link-verification.mjs';
import { extractClosingIssueReferences, extractNegatedClosingReferences } from '../linking.mjs';
import { buildIssueReference } from './pr-issue-linking.mjs';
import { writeSanitizedPublicationFile } from '../../logging/sanitize/token-sanitization.mjs';
import { CLOSING_REFERENCES_LEFT_OUT_MARKER } from '../comments/tool-comments.mjs';

/** Publish through a sanitized temporary file that is always removed. */
const publishFile = async ({ run, owner, repo, prNumber, body, command = 'edit' }) => {
  const directory = await mkdtemp(join(tmpdir(), 'hive-mind-issue-links-'));
  const bodyFile = join(directory, 'body.md');
  return writeSanitizedPublicationFile(bodyFile, body)
    .then(async sanitized => {
      const result = await run(['pr', command, String(prNumber), '--repo', `${owner}/${repo}`, '--body-file', bodyFile]);
      if (!verifiedLinkResult(result)) throw new Error(result?.stderr?.toString().trim() || (command === 'edit' ? 'Could not update pull request body' : 'gh pr comment failed'));
      return sanitized;
    })
    .finally(() => rm(directory, { recursive: true, force: true }));
};
const publishBody = options => publishFile({ ...options, command: 'edit' });

/**
 * Issue #3174: a closing reference the session removed is not added back, so
 * merging will not close that issue. The working session summary is posted
 * before this repair runs, so the pull request gets its own notice, once per
 * set of issues. Best-effort: a failure is logged and never fails the repair.
 */
export const reportLeftOutClosingReferences = async ({ run, owner, repo, prNumber, conflicts, argv = {}, logger = async () => {} }) => {
  if (!conflicts?.length) return false;
  const keys = [...conflicts].sort();
  const tag = `<!-- hive-mind:closing-references-left-out ${keys.join(' ')} -->`;
  try {
    const readComments = async () => {
      const comments = await ghPaginated(run, conversationPath(owner, repo, prNumber));
      if (comments.some(item => typeof item?.body !== 'string')) throw new Error('Incomplete comment list');
      return comments;
    };
    if ((await readComments()).some(comment => comment.body.includes(tag))) return false;
    const references = keys.map(key => (key.startsWith(`${owner}/${repo}#`) && !argv.fork ? `#${key.split('#').pop()}` : key));
    const one = references.length === 1;
    const body = [tag, `⚠️ **${CLOSING_REFERENCES_LEFT_OUT_MARKER}**`, '', `A working session removed the \`Fixes\` line${one ? '' : 's'} an earlier repair added for ${references.join(', ')}. Hive Mind does not add ${one ? 'it' : 'them'} back, so merging this pull request will not close ${one ? 'that issue' : 'those issues'}.`, '', `If ${one ? 'it' : 'they'} should close with this pull request, add the line${one ? '' : 's'} to the description again.`].join('\n');
    const sanitized = await publishFile({ run, owner, repo, prNumber, body, command: 'comment' });
    if (!(await readComments()).some(comment => comment.body === sanitized)) throw new Error('Posted notice could not be verified');
    return true;
  } catch (error) {
    await logger(`⚠️ Could not post the left-out closing references notice: ${error.message}`, { level: 'warning' });
    return false;
  }
};

const HISTORY_QUERY = 'query($owner:String!,$repo:String!,$number:Int!,$endCursor:String) { repository(owner:$owner,name:$repo) { pullRequest(number:$number) { userContentEdits(first:100,after:$endCursor) { nodes { diff } pageInfo { hasNextPage endCursor } } } } }';

/**
 * Issue keys a repair block ("---" then "Fixes #N" lines) closed in any earlier
 * revision of the description. GitHub keeps every revision in userContentEdits,
 * so this survives a session rewriting the whole description, where a hidden
 * marker would be lost. An unreadable history fails closed.
 */
async function fetchRepairedIssueKeys({ owner, repo, prNumber, run }) {
  const pages = await ghJson(run, ['api', 'graphql', '--paginate', '--slurp', '-f', `query=${HISTORY_QUERY}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${prNumber}`]);
  const keys = new Set();
  const incomplete = () => new Error(`Cannot read the description history of PR #${prNumber}`);
  if (!Array.isArray(pages) || !pages.length) throw incomplete();
  const cursors = new Set();
  for (const [index, page] of pages.entries()) {
    const { nodes, pageInfo } = page?.data?.repository?.pullRequest?.userContentEdits ?? {};
    if (page?.errors || !Array.isArray(nodes) || pageInfo?.hasNextPage !== index < pages.length - 1) throw incomplete();
    if (pageInfo.hasNextPage) {
      const cursor = pageInfo.endCursor;
      if (typeof cursor !== 'string' || !cursor.trim() || cursors.has(cursor)) throw incomplete();
      cursors.add(cursor);
    }
    for (const node of nodes) {
      const diff = node?.diff;
      if (typeof diff !== 'string') throw incomplete();
      for (const line of splitRepairBlock(diff.replace(/\r\n/g, '\n')).lines) {
        for (const reference of extractClosingIssueReferences(line)) keys.add(issueKey({ owner: reference.owner || owner, repo: reference.repo || repo, number: reference.number }));
      }
    }
  }
  return keys;
}

export async function repairRequiredIssueLinks({ owner, repo, issueNumber, prNumber, argv = {}, run = runLinkGh, logger = async () => {} }) {
  let issueRef = buildIssueReference({ owner, repo, issueNumber, fork: argv.fork });
  let body = '';
  try {
    for (const [field, value] of Object.entries({ owner, repo, prNumber })) if (!value) throw new Error('Missing pull request field ' + field);
    if (!issueNumber || (currentHost().name === 'github' && Number(issueNumber) === Number(prNumber))) {
      const snapshot = await fetchPullRequestIssueScope({ owner, repo, prNumber, run });
      issueNumber = snapshot.primaryIssue?.number;
      if (!issueNumber) return { checked: true, updated: false, body: snapshot.pr.body || '', issueRef: null, conflicts: [] };
      issueRef = buildIssueReference({ owner, repo, issueNumber, fork: argv.fork });
    }
    const foreign = [];
    const scope = await primaryScope({ owner, repo, issueNumber, prNumber, run, foreign });
    if (!scope.length) {
      // Stale intake can point at a historical PR. Re-evaluate today's
      // description without carrying that number into the repair block.
      const snapshot = await fetchPullRequestIssueScope({ owner, repo, prNumber, run });
      const refreshed = snapshot.primaryIssue?.number;
      if (!refreshed || refreshed === Number(issueNumber)) return { checked: true, updated: false, body: snapshot.pr.body || '', issueRef: null, conflicts: [] };
      issueNumber = refreshed;
      issueRef = buildIssueReference({ owner, repo, issueNumber, fork: argv.fork });
      scope.push(...snapshot.issues.filter(issue => !issue.reference));
      foreign.push(...snapshot.subIssues);
    }
    const readPull = async () => {
      const pr = await ghJson(run, ['api', `repos/${owner}/${repo}/pulls/${prNumber}`]);
      if (pr?.number !== Number(prNumber) || (typeof pr.body !== 'string' && pr.body !== null)) throw new Error('Invalid pull request body');
      return { ...pr, number: Number(prNumber), body: pr.body || '' };
    };
    const pr = await readPull();
    body = pr.body;
    // Issue #3174: the agent's own text decides which sub-issues stay open, and a
    // line an earlier repair appended for such an issue (or for an issue in
    // another repository, #3276) is removed again instead of overriding the agent.
    // Closed sub-issues, sub-issues created after the pull request was opened and
    // sub-issues another open pull request closes are not this pull request's work.
    const { head, lines } = splitRepairBlock(body);
    const split = await splitPullRequestScope({ issues: scope, body: head, repository: { owner, repo }, pr, run });
    const { required, deferred } = split;
    const dropped = [];
    const kept = lines.filter(line => {
      const [reference] = extractClosingIssueReferences(line);
      const target = reference && { owner: reference.owner || owner, repo: reference.repo || repo, number: Number(reference.number) };
      const drop = target && (!isSameRepository(target, { owner, repo }) || deferred.some(issue => issueKey(issue) === issueKey(target)));
      if (drop) dropped.push(issueKey(target));
      return !drop;
    });
    const withBlock = blockLines => (blockLines.length ? `${head}${head.length > 0 ? '\n\n---\n\n' : ''}${blockLines.join('\n')}` : head);
    // Never undo the agent: a sub-issue line an earlier repair added and a
    // session then removed stays removed. The primary issue (#2335) and issues
    // of a repository-mode block (#2212) are always restored. The merge guard
    // still reports the removed issue as missing, so a human decides.
    let missing = missingIssueLinks(withBlock(kept), required, { owner, repo });
    const candidates = missing.filter(issue => issueKey(issue) !== issueKey(scope[0]) && !issue.listed && !issue.reference);
    const history = candidates.length && currentHost().name !== 'github' ? await repairHistory(getProvider(), { owner, repo, type: 'pull', number: prNumber }) : null;
    const repaired = history?.keys ?? (candidates.length ? await fetchRepairedIssueKeys({ owner, repo, prNumber, run }) : new Set());
    const conflicts = candidates.filter(issue => repaired.has(issueKey(issue))).map(issueKey);
    missing = missing.filter(issue => !conflicts.includes(issueKey(issue)));
    for (const { number, phrase } of extractNegatedClosingReferences(head, owner, repo)) await logger(`⚠️ '${phrase}' still closes #${number} on GitHub; write '#${number} stays open' instead`, { level: 'warning' });
    if (foreign.length) await logger(`ℹ️  Not adding closing references for sub-issues in other repositories, which this pull request cannot fix: ${foreign.map(issueKey).join(', ')}`);
    if (deferred.length) await logger(`ℹ️  No closing reference is added for issues this pull request keeps open: ${describeDeferrals(split).join('; ')}`);
    for (const key of conflicts) await logger(`⚠️ #${key.split('#').pop()} was removed from the description by the session; not re-adding its closing reference`, { level: 'warning' });
    await reportLeftOutClosingReferences({ run, owner, repo, prNumber, conflicts, argv, logger });
    if (!missing.length && !dropped.length) return { checked: true, updated: false, body, issueRef, conflicts };
    const added = missing.map(issue => `Fixes ${isSameRepository(issue, { owner, repo }) && !argv.fork ? `#${issue.number}` : `${issue.owner}/${issue.repo}#${issue.number}`}`);
    const updatedBody = withBlock([...kept, ...added]);
    const sanitized = await publishBody({ run, owner, repo, prNumber, body: updatedBody });
    body = (await readPull()).body;
    const expected = required.filter(issue => !conflicts.includes(issueKey(issue)));
    if (body !== sanitized || missingIssueLinks(body, expected, { owner, repo }).length) throw new Error('Pull request links changed or were not saved after repair');
    if (history) await history.remember(candidates.map(issueKey));
    if (dropped.length) await logger(`🔗 Removed ${dropped.length} closing reference(s) an earlier repair added for issues this pull request keeps open or cannot fix: ${dropped.join(', ')}`);
    if (missing.length) await logger(`🔗 Repaired ${missing.length} required issue-closing reference(s) in PR #${prNumber}.`);
    return { checked: true, updated: true, body, issueRef, conflicts };
  } catch (error) {
    await logger(`⚠️ Could not verify all required PR issue links: ${error.message}`, { level: 'warning' });
    return { checked: false, updated: false, body, issueRef, error: error.message };
  }
}
