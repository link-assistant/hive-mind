import { networkFailure } from '../../network/policy.mjs';
import { conversationPath } from '../../git-hosting/context.mjs';
/**
 * Completion evidence boundary for issue-scoped merges (issue #2406), layered
 * on the unchanged issue link checks (issue #2335). All reads fail closed.
 */
import { checkIssueLinksBeforeMerge, ghJson, ghPaginated, issueKey, runLinkGh } from './issue-link-verification.mjs';
import { closedIssueBlocker } from '../solve/closed-issue.mjs';
import { isRequirementsReportEnabled } from '../../prompts/issue-completion.mjs';
import { buildRequirementsBlocker, evaluateRequirementsReport, extractExplicitRequirements, requirementFeedback, requirementSourceDigest } from './issue-requirements.mjs';

async function readFeedback(run, endpoint) {
  const rows = await ghPaginated(run, endpoint);
  const seen = new Set();
  for (const row of rows) {
    const id = row?.id;
    if (seen.has(String(id)) || !((Number.isSafeInteger(id) && id > 0) || (typeof id === 'string' && id.trim())) || !(typeof row.body === 'string' || (row.body === null && endpoint.endsWith('/reviews')))) throw new Error('Invalid requirement feedback');
    seen.add(String(id));
  }
  return rows;
}

/**
 * For each required issue: its explicit acceptance criteria and a digest of
 * the issue, its comments, and the pull request conversation, inline comments
 * and reviews. Issues already read by the link check are not read again.
 */
export async function fetchRequirementSources({ owner, repo, prNumber, issues, run = runLinkGh }) {
  const feedback = (await Promise.all([readFeedback(run, `${conversationPath(owner, repo, prNumber)}`), readFeedback(run, `repos/${owner}/${repo}/pulls/${prNumber}/comments`), readFeedback(run, `repos/${owner}/${repo}/pulls/${prNumber}/reviews`)])).flat();
  const requirements = [];
  for (let index = 0; index < issues.length; index += 4) {
    const batch = await Promise.all(
      issues.slice(index, index + 4).map(async entry => {
        const source = entry.issue || (await ghJson(run, ['api', `repos/${entry.owner}/${entry.repo}/issues/${entry.number}`]));
        if (!source || source.pull_request || source.number !== entry.number || typeof source.title !== 'string' || (typeof source.body !== 'string' && source.body !== null)) throw new Error(`Invalid issue response for ${issueKey(entry)}`);
        const comments = await readFeedback(run, `repos/${entry.owner}/${entry.repo}/issues/${entry.number}/comments`);
        const texts = [source.body || '', ...requirementFeedback([...comments, ...feedback]).map(comment => comment.body)];
        return { owner: entry.owner, repo: entry.repo, number: entry.number, sourceDigest: requirementSourceDigest({ title: source.title, body: source.body || '', comments, feedback }), explicitRequirements: [...new Set(texts.flatMap(extractExplicitRequirements))] };
      })
    );
    requirements.push(...batch);
  }
  return { requirements };
}

/**
 * The same issue scope the merge guard requires, with requirement sources, for
 * the report template script. A link blocker is returned so it can be shown.
 */
export async function fetchRequirementsSnapshot({ owner, repo, prNumber, issueNumber = null, run = runLinkGh }) {
  const links = await checkIssueLinksBeforeMerge({ owner, repo, prNumber, issueNumber, run });
  if (!links.snapshot) throw new Error(links.blocker?.details?.join('; ') || 'Cannot read the pull request issue scope');
  const { headSha, issues } = links.snapshot;
  const { requirements } = issues.length ? await fetchRequirementSources({ owner, repo, prNumber, issues, run }) : { requirements: [] };
  return { headSha, issues: requirements, linkBlocker: links.blocker };
}

/**
 * Links first (issue #2335), then, only with the experimental
 * `requirementsReport` switch (issue #3469), a current and complete requirements
 * report for the same head commit. `headSha` pins the merge with
 * --match-head-commit; `snapshot` is the link snapshot, passed on unchanged for
 * post-merge closing.
 */
export async function checkIssueCompletionBeforeMerge({ owner, repo, prNumber, issueNumber = null, run = runLinkGh, logger = async () => {}, verbose = false, allowCrossRepositoryClosing = true, closedIssuePolicy = null, requirementsReport = isRequirementsReportEnabled() }) {
  const links = await checkIssueLinksBeforeMerge({ owner, repo, prNumber, issueNumber, run, logger, verbose, allowCrossRepositoryClosing });
  const headSha = links.snapshot?.headSha ?? null;
  // Re-evaluate the primary issue after CI and on each merge attempt. It
  // may have reopened or changed reason since the terminal-state probe.
  // Manual merges omit this policy. Link and completion failures take priority.
  const closure = closedIssuePolicy && closedIssueBlocker(links.snapshot?.primaryIssue, closedIssuePolicy);
  if (links.blocker || !links.snapshot?.issues?.length) return { ...links, blocker: links.blocker || closure, headSha };
  if (!requirementsReport) {
    if (verbose) await logger('Requirements report check skipped: it is experimental and off by default (--requirements-report or HIVE_MIND_REQUIREMENTS_REPORT=true enables it)', { verbose: true });
    return { ...links, blocker: closure, headSha };
  }
  try {
    const { snapshot } = links;
    const { requirements } = await fetchRequirementSources({ owner, repo, prNumber, issues: snapshot.issues, run });
    const blocker = evaluateRequirementsReport({ prBody: snapshot.pr.body, headSha, issues: requirements });
    if (!blocker && verbose) await logger(`Requirements verified for ${requirements.length} issue(s) at ${headSha}`, { verbose: true });
    return { blocker: blocker || closure, snapshot, headSha, requirements };
  } catch (error) {
    const detail = `Could not read complete issue or review evidence (${networkFailure(error).code}).`;
    await logger(detail, { level: 'warning' });
    return { blocker: buildRequirementsBlocker([detail], 'issue_completion_verification_failed'), snapshot: null, headSha: null };
  }
}
