/**
 * Mirror a draft's dispatched check runs onto its pull request.
 *
 * A pull request opened with the workflow `GITHUB_TOKEN` starts no
 * `pull_request` runs, so the draft workflow dispatches the checks on the head
 * branch. A `workflow_dispatch` run is attached to no pull request, though, so
 * the pull request showed none of them. Each dispatched run is posted as a
 * commit status on the head SHA, which the pull request does show.
 *
 * @module formal-ai-draft-checks
 */

import { findDispatchedRun } from './dispatch-checks.mjs';

/** Status contexts read `dispatched / <workflow file>`. */
export const CHECK_STATUS_CONTEXT_PREFIX = 'dispatched';

/** GitHub rejects a longer status description. */
const MAX_DESCRIPTION = 140;

const contextFor = workflow => `${CHECK_STATUS_CONTEXT_PREFIX} / ${workflow}`;
const truncate = text => (text.length > MAX_DESCRIPTION ? `${text.slice(0, MAX_DESCRIPTION - 1)}…` : text);
const workflowFileOf = run => String(run?.path || '').split('@')[0];

/**
 * The newest `workflow_dispatch` run of each workflow on `sha`, in `workflows` order.
 *
 * @param {object[]} runs `GET /repos/{repo}/actions/runs` entries
 * @param {{sha: string, workflows: string[]}} options
 * @returns {{workflow: string, run: (object|null)}[]}
 */
export function selectDispatchedRuns(runs, { sha, workflows, repository, ref, receipt }) {
  if (receipt) return workflows.map(workflow => ({ workflow, run: findDispatchedRun(runs, { workflow, sha, ref, repository, started: receipt[workflow].started, url: receipt[workflow].url }) }));
  const candidates = (runs || []).filter(run => run.head_sha === sha && run.event === 'workflow_dispatch');
  return workflows.map(workflow => {
    const matching = candidates.filter(run => workflowFileOf(run) === '.github/workflows/' + workflow);
    const newest = matching.reduce((best, run) => (!best || Date.parse(run.created_at) > Date.parse(best.created_at) ? run : best), null);
    return { workflow, run: newest };
  });
}

// Issue #4029: only these conclusions count as passing. Anything else,
// including a conclusion GitHub adds later or a completed run without one, is a
// failure, so the mirrored check fails closed instead of turning green.
const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

const stateFor = run => {
  if (run.status !== 'completed') return 'pending';
  if (run.conclusion === 'cancelled') return 'error';
  return PASSING_CONCLUSIONS.has(run.conclusion) ? 'success' : 'failure';
};

/**
 * The commit status for one selected run.
 *
 * @param {{workflow: string, run: object}} entry
 * @returns {{state: string, context: string, description: string, target_url: string}}
 */
export function commitStatusForRun({ workflow, run }) {
  const progress = run.status === 'completed' ? run.conclusion || 'completed' : run.status;
  return { state: stateFor(run), context: contextFor(workflow), description: truncate(`${run.name || workflow}: ${progress}`), target_url: run.html_url };
}

/**
 * The status for a workflow whose dispatched run never appeared.
 *
 * @param {string} workflow
 * @param {string} description
 */
export function missingRunStatus(workflow, description) {
  return { state: 'error', context: contextFor(workflow), description: truncate(description) };
}

/**
 * The status for a run still unfinished when the reporter stops following it.
 *
 * Issue #4029: the reporter used to leave such a run `pending` "until the next
 * report", but nothing reports again, so the draft head kept a pending check
 * forever (release run 42614946918 succeeded at 109 minutes, after the
 * 80-minute deadline, and cdeb7d0 still shows `pending`). `error` says the
 * result is unknown, names the elapsed time and links the run.
 *
 * @param {{workflow: string, run: object}} entry
 * @param {number} minutes how long the reporter followed the run
 */
export function unfinishedRunStatus({ workflow, run }, minutes) {
  return { state: 'error', context: contextFor(workflow), description: truncate(`${run.name || workflow}: still ${run.status} after ${minutes} min; open the run for its result`), target_url: run.html_url };
}

/** True once every workflow has a run and every run has completed. */
export const allRunsCompleted = selected => selected.length > 0 && selected.every(({ run }) => run?.status === 'completed');

/** Identifies a status, so an unchanged one is not posted again. */
export const statusKey = status => [status.context, status.state, status.description, status.target_url || ''].join('\u0000');

/**
 * How many polls in a row may fail before the reporter gives up.
 *
 * Issue #4149: one `GET /actions/runs` that GitHub answered with an empty error
 * body ("unexpected end of JSON input") failed the whole `report-checks` job
 * on main, twice within six seconds (runs 45629684702 and 45618594320), while
 * the runs it was following went on to finish. The poll is only a progress
 * read, so a missed one changes nothing: the next one 30 s later sees the same
 * runs. Ten in a row (about five minutes) is no longer a blip, so that failure
 * is surfaced rather than hidden until the deadline.
 */
export const MAX_CONSECUTIVE_POLL_FAILURES = 10;

/**
 * Count one more failed poll, rethrowing `error` once the budget is spent.
 *
 * @param {number} failures - consecutive failed polls so far
 * @param {unknown} error - the poll's failure
 * @param {number} [max]
 * @returns {number} the new count
 */
export function recordPollFailure(failures, error, max = MAX_CONSECUTIVE_POLL_FAILURES) {
  const next = failures + 1;
  if (next >= max) throw error;
  return next;
}

// GitHub creates a row on every POST. A lost reply can be reconciled by
// reading the newest status for that context on the same commit.
export async function publishCheckStatus({ status, sha, repository, api, list }) {
  const matches = row => Number.isSafeInteger(row?.id) && row.id > 0 && !row.error && !row.message && statusKey(row) === statusKey(status);
  const current = async () => (await list(`repos/${repository}/commits/${sha}/statuses?per_page=100`)).find(row => row.context === status.context);
  if (matches(await current())) return;
  let result;
  try {
    result = await api(`repos/${repository}/statuses/${sha}`, { method: 'POST', body: status });
  } catch {
    // Check for acceptance before reporting an uncertain effect.
  }
  if (!matches(result) && !matches(await current())) throw new Error('Could not confirm commit status for ' + status.context);
}
