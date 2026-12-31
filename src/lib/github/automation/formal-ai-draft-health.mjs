/** Pure health decision for the scheduled Formal AI draft check (issues #2323, #2324). */
import { decideDraft, DRAFT_DECISION_ANNOTATION_TITLE, DRAFT_DECISION_CODES, DRAFT_FAILURE_ANNOTATION_TITLE } from './formal-ai-draft.mjs';
import { FINAL_OUTCOME_ANNOTATION, OUTCOME_ANNOTATION, parseDraftOutcome } from './release/formal-ai-draft-outcome.mjs';

export const DRAFT_STEP = 'Open the Formal AI draft';

/** Issues opened since `since` that the draft workflow would attempt. */
export const eligibleIssues = (issues, since) => issues.filter(issue => issue.created_at >= since && decideDraft({ action: 'opened', issue: { ...issue, labels: (issue.labels || []).filter(label => label.name !== 'formal-ai-draft') } }).run);

/** Occupancy is decided inside the attempt step, before the model starts. */
export const isExecutedAttempt = (run, jobs, decisionCode, report) => {
  if (decisionCode === DRAFT_DECISION_CODES.occupied || report?.source === 'invalid-outcome') return false;
  if (report?.source === 'structured' && report.outcome?.process?.started !== true) return false;
  return ['issues', 'workflow_dispatch'].includes(run.event) && jobs.some(job => job.steps?.some(step => step.name === DRAFT_STEP && step.started_at && step.conclusion !== 'skipped'));
};

export function evaluateDraftHealth({ eligible, attempts, occupied = 0, deferred = 0 }) {
  return {
    healthy: !(eligible > occupied + deferred && attempts === 0),
    report: `Formal AI draft health (7 days): ${eligible} eligible issues, ${attempts} executed attempts${occupied ? `, ${occupied} skipped with an open pull request` : ''}${deferred ? `, ${deferred} deferred before effects` : ''}.`,
  };
}

/**
 * A draft that fails the same way every time is not healthy either: dozens of
 * drafts once failed on one known error while this check, counting attempts
 * only, stayed green. Prefer typed outcomes and use prose for historical runs.
 */
export const REPEATED_FAILURE_THRESHOLD = 5;

/** Decisions that are the policy working, not a fault: they neither count nor break a streak. */
const POLICY_SKIPS = new Set([DRAFT_DECISION_CODES.notOpened, DRAFT_DECISION_CODES.pullRequest, DRAFT_DECISION_CODES.botAuthor, DRAFT_DECISION_CODES.optOut, DRAFT_DECISION_CODES.alreadyDrafted, DRAFT_DECISION_CODES.occupied]);
const NO_RECORDED_ERROR = 'failure with no recorded first error';
const DECISION_PREFIX = 'decision_code ';
const OUTCOME_PREFIX = 'outcome ';

/**
 * An error message without the parts that differ per run (ids, paths, durations,
 * release versions), so repeats compare equal. Issue #4055: twelve drafts in a
 * row failed with `[DRAFT_IMAGE_UNAVAILABLE] Could not pull …:2.40.0` and then
 * `…:2.40.1`; the version split them into two streaks below the threshold.
 */
export const normalizeErrorKey = message =>
  String(message || '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '…')
    .replace(/\b0x[0-9a-f]+\b/gi, '…')
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{12,}\b/gi, '…')
    .replace(/\bv?\d+(?:\.\d+){1,3}(?:-[0-9a-z]+(?:\.[0-9a-z]+)*)?\b/gi, '…')
    .replace(/\d{4,}/g, '…')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

/**
 * What one draft run recorded about itself.
 *
 * @param {object} run a workflow run
 * @param {object[]} annotations the draft job's check-run annotations
 */
export function runOutcomeFromAnnotations(run, annotations, job) {
  const entries = title => (annotations || []).filter(annotation => annotation.title === title);
  const titled = title => (entries(title).length === 1 ? entries(title)[0].message : null);
  const outcome = parseDraftOutcome(titled(entries(FINAL_OUTCOME_ANNOTATION).length ? FINAL_OUTCOME_ANNOTATION : OUTCOME_ANNOTATION));
  const common = { url: run.html_url, createdAt: run.created_at, status: run.status, conclusion: run.conclusion, decisionCode: titled(DRAFT_DECISION_ANNOTATION_TITLE) };
  if (outcome && outcome.links.run === run.html_url && (!job?.html_url || !outcome.links.job || job.html_url === outcome.links.job)) return { ...common, source: 'structured', outcome, jobUrl: job?.html_url ?? outcome.links.job };
  if (entries(FINAL_OUTCOME_ANNOTATION).length || entries(OUTCOME_ANNOTATION).length) return { ...common, source: 'invalid-outcome', jobUrl: job?.html_url };
  return { ...common, source: 'legacy-annotation', firstError: titled(DRAFT_FAILURE_ANNOTATION_TITLE), ...(job?.html_url ? { jobUrl: job.html_url } : {}) };
}

/** `undefined`: neutral; `null`: healthy; a string: the fault this run repeats. */
const faultKey = outcome => {
  if (outcome.status !== 'completed' || outcome.conclusion === 'cancelled') return undefined;
  if (POLICY_SKIPS.has(outcome.decisionCode)) return undefined;
  if (outcome.source === 'invalid-outcome') return OUTCOME_PREFIX + 'unconfirmed_draft_outcome';
  if (outcome.outcome) {
    const { primary, solver, infrastructure } = outcome.outcome;
    if (primary.code === 'deferred_before_effects') return undefined;
    if (['implementation_present', 'verified_noop'].includes(primary.code)) return null;
    const cause = primary.code === 'no_requested_implementation' ? solver.terminalState : primary.code === 'infrastructure_failure' ? infrastructure.code : null;
    return `${OUTCOME_PREFIX}${primary.code}${cause ? ` (${cause})` : ''}`;
  }
  if (outcome.conclusion === 'success' || outcome.conclusion === 'skipped' || outcome.conclusion === 'neutral') {
    return outcome.decisionCode && outcome.decisionCode !== DRAFT_DECISION_CODES.run ? `${DECISION_PREFIX}${outcome.decisionCode}` : null;
  }
  return outcome.firstError ? normalizeErrorKey(outcome.firstError) : NO_RECORDED_ERROR;
};

/**
 * The fault the newest runs share, when at least `threshold` of them in a row do.
 *
 * @param {object[]} outcomes from runOutcomeFromAnnotations, in any order
 * @param {{threshold?: number}} [options]
 * @returns {{key: string, count: number, runs: string[], jobs: Array<string|null>}|null} runs newest first
 */
export function findRepeatedFailure(outcomes, { threshold = REPEATED_FAILURE_THRESHOLD } = {}) {
  const newestFirst = [...outcomes].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  let key;
  const runs = [];
  const jobs = [];
  for (const outcome of newestFirst) {
    const fault = faultKey(outcome);
    if (fault === undefined) continue;
    if (fault === null || (key !== undefined && fault !== key)) break;
    key = fault;
    runs.push(outcome.url);
    jobs.push(outcome.jobUrl ?? null);
  }
  return key !== undefined && runs.length >= threshold ? { key, count: runs.length, runs, jobs } : null;
}

/** The text to look for in open issues: the decision code, the `[ERROR_CODE]` an error starts with, or the longest literal part of the error. */
export const trackingIssueSearchPhrase = key => {
  if (key.startsWith(DECISION_PREFIX)) return key.slice(DECISION_PREFIX.length);
  if (key.startsWith(OUTCOME_PREFIX)) return /\(([^()]+)\)$/.exec(key)?.[1] ?? key.slice(OUTCOME_PREFIX.length).replace(/_/g, ' ');
  if (key === NO_RECORDED_ERROR) return null;
  const code = /^\[([A-Z][A-Z0-9_]+)\]/.exec(key)?.[1];
  if (code) return code;
  return (
    key
      .split('…')
      .reduce((longest, part) => (part.trim().length > longest.trim().length ? part : longest), '')
      .trim() || null
  );
};

// Only a complete zero-result search can justify suggesting a new issue.
export async function findTrackingIssue(repository, key, api) {
  const phrase = trackingIssueSearchPhrase(key);
  if (!phrase) return undefined;
  const query = encodeURIComponent(`repo:${repository} is:issue is:open "${phrase.replace(/"/g, ' ')}"`);
  let search;
  try {
    search = await api(`search/issues?q=${query}&per_page=1`);
  } catch {
    return undefined;
  }
  if (search?.incomplete_results !== false || search.message || search.error || !Array.isArray(search.items) || !Number.isSafeInteger(search.total_count)) return undefined;
  if (search.total_count === 0 && search.items.length === 0) return null;
  const issue = search.items[0];
  if (search.total_count < 1 || !Number.isSafeInteger(issue?.number) || issue.number <= 0 || issue.pull_request || issue.state !== 'open' || typeof issue.title !== 'string' || issue.html_url !== 'https://github.com/' + repository + '/issues/' + issue.number) return undefined;
  return issue;
}

/**
 * @param {{key: string, count: number, runs: string[]}} streak
 * @param {{number: number, title: string, html_url: string}|null|undefined} issue an open issue that mentions it
 */
export function formatRepeatedFailureReport(streak, issue) {
  const typed = streak.key.startsWith(OUTCOME_PREFIX);
  const what = streak.key.startsWith(DECISION_PREFIX) ? `ended with the same ${streak.key}` : typed ? `failed with the same ${streak.key}` : `failed with the same first error (legacy annotation fallback): ${streak.key}`;
  const tracking = issue ? `Tracking issue: #${issue.number} ${issue.title} (${issue.html_url})` : issue === null ? 'No open issue mentions it; open one so the failure is tracked.' : 'Tracking issue unknown. Check the open issues before filing a report.';
  return [`The last ${streak.count} draft runs ${what}`, tracking, 'Runs, newest first:', ...streak.runs.map((url, index) => `- ${url}${streak.jobs?.[index] ? ` (job ${streak.jobs[index]})` : ''}`)].join('\n');
}
