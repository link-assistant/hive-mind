import { providerOf } from './provider.mjs';
/**
 * One classification of GitHub check runs, commit statuses and workflow runs,
 * shared by every CI wait loop (the auto-merge watch, the /merge queue, the
 * consensus check, the default-branch waits, the interactive poller).
 *
 * Before this module each loop kept its own list of "failed" conclusions and
 * they disagreed: `action_required` was a failure in one place (restarting the
 * AI, which cannot approve anything), `unknown` in another, "CI was not
 * triggered" (so: mergeable) in a third; `startup_failure` was missing from
 * two of them.
 *
 * GitHub values:
 *  - check run `status`: queued, in_progress, completed, waiting, requested, pending
 *  - check run `conclusion`: success, failure, neutral, cancelled, skipped,
 *    timed_out, action_required, stale, startup_failure, null
 *  - workflow run `status` additionally: action_required, waiting
 *  - commit status `state`: success, failure, error, pending
 */

export const PASSED_CONCLUSIONS = Object.freeze(['success', 'skipped', 'neutral']);
/** Genuine failures: the code or the workflow file is wrong, the AI can fix them. */
export const FAILED_CONCLUSIONS = Object.freeze(['failure', 'error', 'timed_out', 'startup_failure']);
/** A person has to approve the run before it can start (fork PRs, first-time contributors). */
export const APPROVAL_CONCLUSIONS = Object.freeze(['action_required']);
export const APPROVAL_STATUSES = Object.freeze(['action_required']);
export const CANCELLED_CONCLUSIONS = Object.freeze(['cancelled']);
export const STALE_CONCLUSIONS = Object.freeze(['stale']);
/** Not finished yet. `waiting` (environment protection rule / wait timer) gets the bounded wait of github-ci-unstarted-runs. */
export const PENDING_STATUSES = Object.freeze(['in_progress', 'waiting', 'requested', 'pending']);
export const QUEUED_STATUSES = Object.freeze(['queued']);

/**
 * Workflow-run events whose check suites GitHub does not attach to a pull
 * request: their results never reach the PR merge state.
 */
export const OUT_OF_BAND_EVENTS = Object.freeze(['workflow_dispatch', 'schedule', 'repository_dispatch', 'workflow_run']);

export const CHECK_STATES = Object.freeze({
  PASSED: 'passed',
  FAILED: 'failed',
  APPROVAL: 'approval',
  CANCELLED: 'cancelled',
  STALE: 'stale',
  PENDING: 'pending',
  QUEUED: 'queued',
  UNKNOWN: 'unknown',
});

/** `action_required` as a status (workflow runs) or as a conclusion (check and workflow runs). */
const needsAction = item => APPROVAL_STATUSES.includes(item?.status) || APPROVAL_CONCLUSIONS.includes(item?.conclusion);
export const isApprovalRequired = item => needsAction(item) && item?.type !== 'status' && (item?.type === 'check_run' || item?.app || item?.provider !== undefined ? providerOf(item) === 'github-actions' : true);

/**
 * Classify one check run, commit status (already mapped to status/conclusion)
 * or workflow run.
 *
 * @param {{ status?: string, conclusion?: string|null }} item
 * @returns {string} one of CHECK_STATES
 */
export const classifyCheckState = item => {
  if (isApprovalRequired(item)) return CHECK_STATES.APPROVAL;
  if (needsAction(item)) return providerOf(item) ? CHECK_STATES.FAILED : CHECK_STATES.UNKNOWN;
  const conclusion = item?.conclusion ?? null;
  if (conclusion == null || conclusion === '') return QUEUED_STATUSES.includes(item?.status) ? CHECK_STATES.QUEUED : CHECK_STATES.PENDING;
  if (PASSED_CONCLUSIONS.includes(conclusion)) {
    if (QUEUED_STATUSES.includes(item.status)) return CHECK_STATES.QUEUED;
    if (PENDING_STATUSES.includes(item.status)) return CHECK_STATES.PENDING;
    return item.status == null || item.status === 'completed' ? CHECK_STATES.PASSED : CHECK_STATES.UNKNOWN;
  }
  if (FAILED_CONCLUSIONS.includes(conclusion)) return CHECK_STATES.FAILED;
  if (CANCELLED_CONCLUSIONS.includes(conclusion)) return CHECK_STATES.CANCELLED;
  if (STALE_CONCLUSIONS.includes(conclusion)) return CHECK_STATES.STALE;
  return CHECK_STATES.UNKNOWN;
};

/**
 * Bucket checks and decide one overall status. Pure.
 *
 * Order of precedence:
 *  1. every check passed → `success`;
 *  2. a check needs an approval and none failed → `approval_required`,
 *     decided at once: waiting for the other checks cannot change the
 *     outcome, a person has to act;
 *  3. something is running or queued → `pending`;
 *  4. failures (with or without cancellations) → `failure`; a genuine
 *     failure outranks an approval, because the AI can fix it;
 *  5. only cancelled / stale → `cancelled`;
 *  6. anything else (an unrecognised conclusion) → `unknown`.
 *
 * @param {Array} checks
 * @returns {{ status: string, passedChecks, failedChecks, approvalChecks, cancelledChecks, staleChecks, pendingChecks, queuedChecks, unknownChecks, hasFailures, hasApproval, hasCancelled, hasStale, hasPending, hasQueued, allPassed }}
 */
export const summarizeCheckStates = (checks = []) => {
  const buckets = { passed: [], failed: [], approval: [], cancelled: [], stale: [], pending: [], queued: [], unknown: [] };
  for (const check of checks || []) buckets[classifyCheckState(check)].push(check);
  const total = (checks || []).length;
  const hasFailures = buckets.failed.length > 0;
  const hasApproval = buckets.approval.length > 0;
  const hasCancelled = buckets.cancelled.length > 0;
  const hasStale = buckets.stale.length > 0;
  const hasPending = buckets.pending.length > 0;
  const hasQueued = buckets.queued.length > 0;
  const allPassed = total > 0 && buckets.passed.length === total;
  let status;
  if (total === 0) status = 'no_checks';
  else if (allPassed) status = 'success';
  else if (hasApproval && !hasFailures) status = 'approval_required';
  else if (hasPending || hasQueued) status = 'pending';
  else if (hasFailures) status = 'failure';
  else if (hasCancelled || hasStale) status = 'cancelled';
  else status = 'unknown';
  return {
    status,
    passedChecks: buckets.passed,
    failedChecks: buckets.failed,
    approvalChecks: buckets.approval,
    cancelledChecks: buckets.cancelled,
    staleChecks: buckets.stale,
    pendingChecks: buckets.pending,
    queuedChecks: buckets.queued,
    unknownChecks: buckets.unknown,
    hasFailures,
    hasApproval,
    hasCancelled,
    hasStale,
    hasPending,
    hasQueued,
    allPassed,
  };
};

export const isOutOfBandRun = run => OUT_OF_BAND_EVENTS.includes(run?.event);

/**
 * Split workflow runs into those that belong to the pull request and the
 * out-of-band ones (dispatch, schedule, …) that never decide its merge state.
 * A run without an `event` is kept as relevant.
 */
export const splitRunsByRelevance = (runs = []) => {
  const relevant = [];
  const outOfBand = [];
  for (const run of runs || []) (isOutOfBandRun(run) ? outOfBand : relevant).push(run);
  return { relevant, outOfBand };
};

/**
 * Bucket workflow runs (the same rules as checks) after dropping out-of-band
 * runs unless `includeOutOfBand` is set.
 *
 * @param {Array} runs - getWorkflowRunsForSha shape
 * @param {{ includeOutOfBand?: boolean }} [options]
 * @returns {Object} summarizeCheckStates result plus `relevantRuns`, `outOfBandRuns`, `completedRuns`, `incompleteRuns`
 */
export const summarizeRunStates = (runs = [], { includeOutOfBand = false } = {}) => {
  const { relevant, outOfBand } = splitRunsByRelevance(runs);
  const considered = includeOutOfBand ? [...(runs || [])] : relevant;
  const summary = summarizeCheckStates(considered);
  return {
    ...summary,
    status: considered.length === 0 ? 'no_runs' : summary.status,
    relevantRuns: relevant,
    outOfBandRuns: outOfBand,
    completedRuns: considered.filter(run => run?.status === 'completed'),
    incompleteRuns: considered.filter(run => run?.status !== 'completed' && !isApprovalRequired(run)),
  };
};

export default {
  PASSED_CONCLUSIONS,
  FAILED_CONCLUSIONS,
  APPROVAL_CONCLUSIONS,
  APPROVAL_STATUSES,
  CANCELLED_CONCLUSIONS,
  STALE_CONCLUSIONS,
  PENDING_STATUSES,
  QUEUED_STATUSES,
  OUT_OF_BAND_EVENTS,
  CHECK_STATES,
  isApprovalRequired,
  classifyCheckState,
  summarizeCheckStates,
  isOutOfBandRun,
  splitRunsByRelevance,
  summarizeRunStates,
};
