/**
 * Issue #4048: keep the auto-restart-until-mergeable loop from waiting
 * silently forever on CI signals that will never change.
 *
 * The loop calls this monitor when
 *  - the multi-mechanism CI consensus disagrees (no merge blockers, but the
 *    consensus check refuses to declare the PR mergeable), and
 *  - getMergeBlockers reports `ci_pending` while every check run passed
 *    (a workflow run on HEAD is not completed, but none of its jobs exist).
 *
 * It then
 *  1. logs *why* the mechanisms disagree (which checks, which runs);
 *  2. finds HEAD workflow runs stuck in `queued` with no jobs ("ghost" runs
 *     left behind by a GitHub Actions incident), checks githubstatus.com,
 *     logs the incidents that overlap the time they were queued and, only
 *     when GitHub reports no active Actions/Webhooks incident, cancels and
 *     re-runs them (bounded by HIVE_MIND_STUCK_RUN_RERUN_ATTEMPTS). Runs that
 *     started on their own are never touched;
 *  3. after HIVE_MIND_CONSENSUS_DISAGREE_NOTICE_CHECKS identical consecutive
 *     disagreements, posts one PR comment per HEAD commit explaining what is
 *     holding the merge, instead of polling silently for 12+ hours;
 *  4. (issue #4091) classifies every non-completed HEAD run. Runs that have
 *     not started — `pending` in a concurrency queue, `waiting` /
 *     `action_required` for an approval — get a bounded wait: one PR notice
 *     after HIVE_MIND_STUCK_PENDING_RUN_MINUTES, then a `stop` decision after
 *     HIVE_MIND_STUCK_PENDING_RUN_STOP_MINUTES. They are never cancelled or
 *     re-run (that would lose their place in the queue).
 */

import { stuckCiRuns } from '../../config/config.mjs';
import { createGhostRunState, decideGhostRunAction, describeConsensusDisagreement, formatDuration, retriggerGhostRuns, rerunSettledGhostRuns } from '../ci/ci-stuck-runs.mjs';
import { fetchProviderIncidents, fetchProviderStatus, formatProviderStatusSummary } from '../../agents/tools/provider-status.mjs';
import { CI_WAIT_STUCK_MARKER } from '../comments/tool-comments.mjs';
import { RUN_KINDS, buildUnstartedRunNoticeComment, classifyIncompleteRuns, decideGhostRunStop, decideUnstartedRunWait, describeIncompleteRun, isoMinute, summarizeUnstartedRuns } from '../ci/ci-unstarted-runs.mjs';
import { splitRunsByRelevance } from '../../../ci-state/lib/states.mjs';

/**
 * Pure: the PR comment posted when the CI wait has been stuck for a while.
 */
export const buildStuckCiNoticeComment = ({ sha, reasons = [], checks, ghostRuns = [], githubStatusLine = '', incidents = [], ghostAction = null }) => {
  const lines = [`## ⚠️ ${CI_WAIT_STUCK_MARKER}`, '', `The pull request is not announced as ready to merge because the CI signals for \`${String(sha || '').substring(0, 7) || 'HEAD'}\` have not agreed for ${checks} consecutive checks:`, ''];
  for (const reason of reasons) lines.push(`- ${reason}`);
  if (ghostRuns.length > 0) {
    lines.push('', 'Workflow runs stuck in `queued` with no jobs (they never started):', '');
    for (const run of ghostRuns.slice(0, 10)) lines.push(`- [${run.name}](${run.html_url}) — queued for ${formatDuration(run.queuedForMs || 0)}`);
  }
  if (githubStatusLine) lines.push('', `GitHub status: ${githubStatusLine}`);
  if (incidents.length > 0) {
    lines.push('', 'GitHub incidents that overlap the wait:', '');
    for (const incident of incidents.slice(0, 5)) lines.push(`- [${incident.name}](${incident.url}) (${incident.impact}, ${incident.status})`);
  }
  if (ghostAction === 'exhausted') lines.push('', 'Automatic cancel + re-run of the stuck runs did not help. Please re-run or cancel them manually.');
  lines.push('', 'Monitoring continues; this comment is posted once per commit.');
  return lines.join('\n');
};

/** Identity of a disagreement that ignores durations, so the streak survives ticking clocks. */
const disagreementKey = (sha, mechanisms) =>
  [
    sha,
    ...Object.entries(mechanisms || {})
      .filter(([, value]) => value && !value.skipped && value.complete === false)
      .map(([name]) => name),
  ].join('|');

export const createStuckCiMonitor = ({ owner, repo, prNumber, log, formatAligned, verbose = false, $, postComment, getWorkflowRunsForSha, getWorkflowRunJobsCount, cancelWorkflowRun, rerunWorkflowRun, config = stuckCiRuns, now = () => Date.now(), statusDeps = {} }) => {
  config = { ...stuckCiRuns, ...config };
  const ghostState = createGhostRunState();
  const ghostMinAgeMs = config.queuedMinutes * 60 * 1000;
  const unstartedNotices = new Map(); // Issue #4091: sha → when the "not started" notice was posted
  const notifiedShas = new Set();
  const reportedOutOfBand = new Set(); // Issue #4258: "sha:run ids" already logged as ignored
  let streak = { key: null, count: 0 };
  let lastGhostSummary = { key: null, githubStatusLine: '', incidents: [], action: null };

  const say = (icon, label, text, indent = 2) => log(formatAligned(icon, label, text, indent));

  const recoverGhostRuns = async ({ ghostRuns, headRuns }) => {
    for (const result of await rerunSettledGhostRuns({ state: ghostState, runs: headRuns, rerunWorkflowRun, owner, repo, verbose })) {
      await say(result.ok ? '🔁' : '⚠️', 'Stuck run re-run:', `${result.name} (${result.runId}) ${result.ok ? 'started' : `failed: ${result.error}`}`);
    }
    if (ghostRuns.length === 0) return null;
    for (const run of ghostRuns) await say('👻', 'Stuck in queued:', `${run.name} — no jobs for ${formatDuration(run.queuedForMs)} — ${run.html_url}`);
    const githubStatus = await fetchProviderStatus('github', statusDeps);
    const githubStatusLine = formatProviderStatusSummary(githubStatus);
    if (githubStatusLine) await say('🌐', 'GitHub status:', githubStatusLine);
    const key = ghostRuns.map(run => `${run.id}:${run.runStartedAt || run.createdAt}`).join(',');
    if (key !== lastGhostSummary.key) {
      const from = Math.min(...ghostRuns.map(run => new Date(run.runStartedAt || run.createdAt).getTime()).filter(Number.isFinite));
      const incidents = Number.isFinite(from) ? await fetchProviderIncidents('github', { ...statusDeps, from, to: now() }) : { ok: false, incidents: [] };
      lastGhostSummary = { key, githubStatusLine, incidents: incidents.incidents || [], action: null };
      for (const incident of lastGhostSummary.incidents) await say('📰', 'GitHub incident overlaps:', `${incident.name} (${incident.impact}, ${incident.status}) ${incident.createdAt} → ${incident.resolvedAt || 'unresolved'} ${incident.url || ''}`);
    }
    lastGhostSummary.githubStatusLine = githubStatusLine;
    const decision = decideGhostRunAction({ ghostRuns, githubStatus, attemptsByRun: ghostState.attemptsByRun, maxAttempts: config.rerunAttempts });
    lastGhostSummary.action = decision.action;
    if (decision.action === 'wait-for-github') {
      await say('⏳', 'Waiting for GitHub:', 'an incident is active; stuck runs will be re-triggered only after it is resolved and only if they still have not started');
    } else if (decision.action === 'wait-status-unknown') {
      await say('⏳', 'Not re-triggering yet:', `githubstatus.com is unreachable (${decision.error}); an outage cannot be ruled out`);
    } else if (decision.action === 'exhausted') {
      await say('⚠️', 'Stuck runs not recovered:', config.rerunAttempts > 0 ? `re-triggered ${config.rerunAttempts} time(s) already; leaving them for a human` : 'automatic re-trigger is disabled (HIVE_MIND_STUCK_RUN_RERUN_ATTEMPTS=0)');
    } else if (decision.action === 'retrigger') {
      for (const result of await retriggerGhostRuns({ runs: decision.runs, state: ghostState, cancelWorkflowRun, owner, repo, verbose })) {
        await say(result.ok ? '🔄' : '⚠️', 'Stuck run cancelled:', `${result.name} (${result.runId}) via ${result.step}${result.ok ? ' — it will be re-run once GitHub reports it completed' : ` failed: ${result.error}`}`);
      }
    }
    return decision;
  };

  const trackStreak = async ({ sha, mechanisms, reasons, ghostRuns }) => {
    const key = disagreementKey(sha, mechanisms);
    streak = key === streak.key ? { key, count: streak.count + 1 } : { key, count: 1 };
    const exhausted = lastGhostSummary.action === 'exhausted' && ghostRuns.length > 0;
    if (!sha || notifiedShas.has(sha) || !(config.disagreeNoticeChecks > 0) || (streak.count < config.disagreeNoticeChecks && !exhausted)) return;
    notifiedShas.add(sha);
    const body = buildStuckCiNoticeComment({ sha, reasons, checks: streak.count, ghostRuns, githubStatusLine: lastGhostSummary.githubStatusLine, incidents: lastGhostSummary.incidents, ghostAction: lastGhostSummary.action });
    try {
      await postComment({ $, owner, repo, targetNumber: prNumber, body });
      await say('💬', 'Posted CI wait notice:', `signals disagreed for ${streak.count} consecutive checks`);
    } catch (error) {
      await say('⚠️', 'Could not post CI wait notice:', error?.message || String(error));
    }
  };

  const handleUnstartedRuns = async ({ sha, classified }) => {
    const decision = decideUnstartedRunWait({ runs: classified, noticePostedAt: unstartedNotices.get(sha) ?? null, config, now: now() });
    const summary = summarizeUnstartedRuns(decision.runs);
    if (decision.action === 'none') return { action: 'none', summary };
    const stopText = decision.stopAt ? `stops waiting at ${isoMinute(decision.stopAt)}` : 'no stop limit (HIVE_MIND_STUCK_PENDING_RUN_STOP_MINUTES=0)';
    if (decision.action === 'notice') {
      unstartedNotices.set(sha, now());
      const recomputed = decideUnstartedRunWait({ runs: classified, noticePostedAt: now(), config, now: now() });
      const body = buildUnstartedRunNoticeComment({ sha, runs: decision.runs, kind: decision.kind, ageMs: decision.ageMs, stopAt: recomputed.stopAt });
      try {
        await postComment({ $, owner, repo, targetNumber: prNumber, body });
        await say('💬', 'Posted CI wait notice:', `${decision.kind === RUN_KINDS.APPROVAL ? 'approval needed' : decision.kind === RUN_KINDS.WAITING_FOR_RUNNER ? 'jobs queued for runners' : 'runs held by a concurrency queue'} for ${formatDuration(decision.ageMs)}; ${stopText}`);
      } catch (error) {
        await say('⚠️', 'Could not post CI wait notice:', error?.message || String(error));
      }
      return { action: 'wait', summary, stopAt: recomputed.stopAt, kind: decision.kind };
    }
    if (decision.action === 'stop') return { ...decision, summary };
    await say('⏳', 'Not started yet:', `${summary}; ${stopText}`, 4);
    return { action: 'wait', summary, stopAt: decision.stopAt, kind: decision.kind };
  };

  return {
    ghostMinAgeMs,
    /** Extra checkCIConsensus options: the PR merge state and ghost-run detection. */
    consensusOptions: ({ mergeStatus = null } = {}) => ({ mergeStatus, getWorkflowRunJobsCount, ghostMinAgeMs }),
    /** Consensus disagreed although getMergeBlockers found nothing. */
    async onDisagreement(consensus, { sha }) {
      const reasons = consensus.reasons?.length ? consensus.reasons : describeConsensusDisagreement(consensus.mechanisms);
      for (const reason of reasons) await say('', 'Reason:', reason, 4);
      for (const ghost of consensus.mechanisms?.allCommitsCI?.ignoredGhostRuns || []) {
        await say('', 'Ignored ghost run:', `${ghost.sha.substring(0, 7)} ${ghost.name} — queued with no jobs for ${formatDuration(ghost.queuedForMs)}`, 4);
      }
      const ghostRuns = consensus.mechanisms?.workflowRunsAPI?.ghostRuns || [];
      await recoverGhostRuns({ ghostRuns, headRuns: consensus.workflowRuns || [] });
      await trackStreak({ sha, mechanisms: consensus.mechanisms, reasons, ghostRuns });
    },
    /**
     * Every check run passed, but a HEAD workflow run is still not completed.
     * Issue #4091: classify each such run; runs that have not started
     * (concurrency queue, approval) get a bounded wait: one PR notice, then an
     * explicit stop decision. They are never cancelled or re-run.
     *
     * @returns {Promise<{action: string, summary?: string, reason?: string, message?: string, details?: string[], stopAt?: number|null}>}
     */
    async onPendingWorkflowRuns({ sha, queuedOnly = false }) {
      if (!sha) return { action: 'none' };
      // Issue #4258: out-of-band runs (workflow_dispatch, schedule, …) are not part of the PR
      // merge state. Their ghost runs are reported once, never waited on or re-triggered.
      const { relevant: headRuns, outOfBand } = splitRunsByRelevance(await getWorkflowRunsForSha(owner, repo, sha, false));
      const ignored = outOfBand.filter(run => run.status !== 'completed');
      const ignoredKey = ignored.map(run => run.id).join(',');
      if (ignoredKey && !reportedOutOfBand.has(`${sha}:${ignoredKey}`)) {
        reportedOutOfBand.add(`${sha}:${ignoredKey}`);
        for (const run of ignored) await say('ℹ️', 'Ignoring out-of-band run:', `${run.name} (${run.event}, ${run.status}) — not part of the pull request merge state — ${run.html_url || run.id}`, 4);
      }
      const incomplete = headRuns.filter(run => run.status !== 'completed');
      const classified = await classifyIncompleteRuns(incomplete, { getJobsCount: runId => getWorkflowRunJobsCount(owner, repo, runId, false), now: now() });
      for (const run of classified) {
        if (run.kind !== RUN_KINDS.RUNNING) await say(run.kind === RUN_KINDS.APPROVAL ? '✋' : '⏸️', 'Run state:', describeIncompleteRun(run), 4);
      }
      // With queued checks, inspect only confirmed waits. Do not enter
      // ghost cancellation while any check is still queued.
      if (queuedOnly) return classified.every(run => run.kind === RUN_KINDS.WAITING_FOR_RUNNER && run.jobs > 0) ? handleUnstartedRuns({ sha, classified }) : { action: 'none' };
      const unstarted = await handleUnstartedRuns({ sha, classified });
      const ghostRuns = classified.filter(run => run.kind === RUN_KINDS.GHOST_QUEUED && run.ageMs >= ghostMinAgeMs);
      if (ghostRuns.length === 0 && ghostState.awaitingRerun.size === 0) {
        streak = { key: null, count: 0 };
        return unstarted;
      }
      const ghostDecision = await recoverGhostRuns({ ghostRuns, headRuns });
      if (ghostRuns.length === 0) return unstarted;
      const mechanisms = { workflowRunsAPI: { complete: false, total: headRuns.length, inProgress: incomplete.length, ghostRuns } };
      await trackStreak({ sha, mechanisms, reasons: describeConsensusDisagreement(mechanisms), ghostRuns });
      // Issue #4258: ghost runs get a bounded wait too, not the 24 h watch timeout.
      const ghostStop = decideGhostRunStop({ runs: classified, ghostRuns, ghostAction: ghostDecision?.action || null, awaitingRerun: ghostState.awaitingRerun.size, config });
      if (ghostStop.action === 'stop') return { ...ghostStop, summary: unstarted.summary || `${ghostRuns.length} run(s) queued with no jobs for ${formatDuration(ghostStop.ageMs)}` };
      return unstarted;
    },
    /** The consensus agreed or the loop moved on: start counting from zero. */
    reset() {
      streak = { key: null, count: 0 };
    },
    /** The consensus agreed: reset, and say why a non-passing check did not hold the merge. */
    async onAgreement(consensus) {
      streak = { key: null, count: 0 };
      const note = consensus?.mechanisms?.checkRunsAPI?.note;
      if (note) await say('ℹ️', 'CheckRuns:', note);
      for (const check of consensus?.mechanisms?.checkRunsAPI?.outOfBandChecks || []) await say('', 'Out-of-band:', `${check.name} (${check.conclusion || check.status}, ${check.event}) ${check.workflowRunUrl || ''}`.trim(), 4);
    },
    // Exposed for tests.
    get state() {
      return { ghostState, streak, notifiedShas, lastGhostSummary, unstartedNotices };
    },
  };
};

export default { createStuckCiMonitor, buildStuckCiNoticeComment };
