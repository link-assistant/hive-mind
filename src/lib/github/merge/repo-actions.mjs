#!/usr/bin/env node
import { supersededFailures } from '../../../ci-state/lib/provider.mjs';
/**
 * GitHub Repository-Wide Actions Monitoring
 *
 * Issue #1503: Functions to check and wait for ALL active GitHub Actions
 * workflow runs across the entire repository. This is the "absolute safety
 * mechanism" modeled after the /merge command's waitForBranchCI pattern.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1503
 */

import { promisify } from 'util';
import { exec as execCallback } from 'child_process';
import { runShell } from '../../git-hosting/routing.mjs';
import { githubLimits } from '../../config/config.mjs';
import { ghWithRateLimitRetry, isReadOnlyGhCommand } from '../rate-limit.mjs';
import { cancellableSleep } from '../../runtime/interruptible-sleep.mjs';
import { describeConsensusDisagreement, findGhostQueuedRuns, formatDuration, isAuthoritativeCleanMergeState, partitionOutOfBandChecks, queuedForMs } from '../ci/ci-stuck-runs.mjs'; // Issue #4048
import { isOutOfBandRun, splitRunsByRelevance } from '../../../ci-state/lib/states.mjs'; // Issue #4258
const execRaw = promisify(execCallback);
// Issue #1722: raise exec maxBuffer above Node's 1 MB default for paginated gh
// API responses (workflow runs can easily exceed that on busy repos).
// Issue #1726: wrap with rate-limit retry so a 5,000/hr quota hit waits for
// reset instead of bubbling up as a generic fetch failure.
// hive-exec-timeout-ok: every call gets githubLimits.execTimeoutMs unless it passes its own timeout
const exec = (cmd, opts = {}) =>
  ghWithRateLimitRetry(() => runShell(execRaw, cmd, { maxBuffer: githubLimits.bufferMaxSize, timeout: githubLimits.execTimeoutMs, ...opts }), {
    label: `gh exec (${cmd.split(/\s+/).slice(0, 3).join(' ')})`,
    retryTruncatedReply: isReadOnlyGhCommand(cmd),
  });

// Statuses we treat as "not yet finished".
const ACTIVE_RUN_STATUSES = ['in_progress', 'queued', 'waiting', 'requested', 'pending'];
const SUPERSEDED_QUEUE_GRACE_MS = 30 * 60_000;

/**
 * Get ALL active workflow runs across the entire repository (no branch filter).
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{runs: Array, hasActiveRuns: boolean, count: number}>}
 */
export async function getAllActiveRepoRuns(owner, repo, verbose = false) {
  // Issue #1722: filter on the server side per status to avoid pulling the full
  // history of workflow runs (which can exceed exec maxBuffer). Also: do not
  // swallow errors as "no active runs" — bubble them up so callers can retry
  // instead of merging on top of a still-running CI run.
  const seen = new Set();
  const runs = [];
  for (const status of ACTIVE_RUN_STATUSES) {
    const { stdout } = await exec(`gh api "repos/${owner}/${repo}/actions/runs?status=${status}&per_page=100" --paginate --slurp`);
    const pages = JSON.parse(stdout.trim() || '[]');
    for (const page of pages) {
      for (const run of page.workflow_runs || []) {
        if (seen.has(run.id)) continue;
        seen.add(run.id);
        runs.push({
          id: run.id,
          name: run.name,
          status: run.status,
          head_branch: run.head_branch,
          head_sha: run.head_sha?.slice(0, 7),
        });
      }
    }
  }
  if (verbose && runs.length > 0) {
    console.log(`[VERBOSE] repo-actions: ${runs.length} active run(s) in ${owner}/${repo}`);
    for (const r of runs) console.log(`[VERBOSE] repo-actions:   ${r.name} (${r.status}) on ${r.head_branch}`);
  }
  return { runs, hasActiveRuns: runs.length > 0, count: runs.length };
}

/**
 * Wait for ALL active workflow runs in the repository to complete.
 * Blocks until every in-progress/queued run across ALL branches finishes.
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {Object} options - Wait options (timeout, pollInterval, onStatusUpdate)
 * @param {Function} [options.isCancelled] - Issue #2072: polled during the poll delay so a
 *   cancel (or SIGINT/SIGTERM) aborts the wait instead of sleeping out a full 5-minute interval
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{success: boolean, waitedForRuns: boolean, timedOut: boolean, remainingRuns: Array}>}
 */
export async function waitForAllRepoActions(owner, repo, options = {}, verbose = false) {
  const { timeout = 45 * 60 * 1000, pollInterval = 5 * 60 * 1000, onStatusUpdate = null, isCancelled = null } = options;
  const startTime = Date.now();
  let peakRunCount = 0;

  while (Date.now() - startTime < timeout) {
    // Issue #2072: no stage of the merge flow may hold up a cancel.
    if (isCancelled?.()) {
      return { success: false, waitedForRuns: peakRunCount > 0, timedOut: false, cancelled: true, remainingRuns: [] };
    }
    let active;
    try {
      active = await getAllActiveRepoRuns(owner, repo, verbose);
    } catch (error) {
      // Issue #1722: do not silently treat fetch errors as "no active runs".
      // Log and retry on the next poll instead.
      console.error(`[ERROR] repo-actions: Error checking repo CI: ${error.message}`);
      await cancellableSleep(pollInterval, isCancelled);
      continue;
    }
    if (onStatusUpdate) {
      try {
        await onStatusUpdate({ ...active, elapsedMs: Date.now() - startTime });
      } catch {
        // Ignore callback errors — continue monitoring
      }
    }
    if (!active.hasActiveRuns) {
      return { success: true, waitedForRuns: peakRunCount > 0, timedOut: false, remainingRuns: [] };
    }
    peakRunCount = Math.max(peakRunCount, active.count);
    await cancellableSleep(pollInterval, isCancelled);
  }
  // Issue #2072: a cancel landing as the timeout expires must not trigger another API round-trip.
  if (isCancelled?.()) {
    return { success: false, waitedForRuns: peakRunCount > 0, timedOut: false, cancelled: true, remainingRuns: [] };
  }
  // Issue #1722: if the timeout-final check throws, surface that as an error
  // rather than reporting "no remaining runs".
  let finalRuns;
  try {
    finalRuns = await getAllActiveRepoRuns(owner, repo, verbose);
  } catch (error) {
    console.error(`[ERROR] repo-actions: Final CI check failed after timeout: ${error.message}`);
    return { success: false, waitedForRuns: true, timedOut: true, remainingRuns: [] };
  }
  return { success: false, waitedForRuns: true, timedOut: true, remainingRuns: finalRuns.runs };
}

/**
 * Get all commit SHAs for a pull request branch.
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<string[]>} Array of commit SHAs
 */
export async function getPRCommitShas(owner, repo, prNumber, verbose = false) {
  try {
    const { stdout } = await exec(`gh api "repos/${owner}/${repo}/pulls/${prNumber}/commits" --paginate --jq '[.[].sha]'`);
    const shas = JSON.parse(stdout.trim() || '[]');
    if (verbose && shas.length > 1) {
      console.log(`[VERBOSE] pr-commits: ${shas.length} commits on PR #${prNumber}`);
    }
    return shas;
  } catch {
    return [];
  }
}

/**
 * Issue #1712: Collect every active (in_progress / pending / queued / waiting / requested)
 * workflow run on the PR branch — across ALL commits, not only the head SHA.
 *
 * Why this exists: when the user watches `/merge`, the GitHub Actions tab shows yellow
 * dots for every commit that ever had a run, including older commits whose runs were
 * automatically cancelled by GitHub's concurrency group. The verbose log used to list
 * only the head-SHA runs, so a user comparing the log to the GitHub UI would see
 * "1 workflow run" in the log but two yellow dots on screen — looking like a bug.
 *
 * Returns runs grouped by SHA, deduplicated by run.id (a single run can be associated
 * with one SHA, but the same workflow file can produce runs on multiple SHAs).
 *
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @param {string} headSha - The PR head SHA (used to mark which group is "current")
 * @param {boolean} verbose - Whether to log verbose output
 * @param {Function} getWorkflowRunsForSha - Function to get workflow runs for a SHA
 * @returns {Promise<{groups: Array<{sha: string, isHead: boolean, runs: Array}>, totalActive: number, headActive: number, otherActive: number}>}
 */
export async function getActivePRWorkflowRuns(owner, repo, prNumber, headSha, verbose, getWorkflowRunsForSha) {
  const shas = await getPRCommitShas(owner, repo, prNumber, false);
  if (shas.length === 0) {
    return { groups: [], totalActive: 0, headActive: 0, otherActive: 0 };
  }

  const ACTIVE_STATUSES = new Set(['in_progress', 'pending', 'queued', 'waiting', 'requested']);
  const groups = [];
  const seenRunIds = new Set();
  let totalActive = 0;
  let headActive = 0;
  let otherActive = 0;

  for (const sha of shas) {
    const runs = await getWorkflowRunsForSha(owner, repo, sha, false);
    const activeRuns = runs.filter(r => ACTIVE_STATUSES.has(r.status) && !seenRunIds.has(r.id));
    for (const r of activeRuns) seenRunIds.add(r.id);
    if (activeRuns.length === 0) continue;

    const isHead = sha === headSha;
    groups.push({ sha, isHead, runs: activeRuns });
    totalActive += activeRuns.length;
    if (isHead) headActive += activeRuns.length;
    else otherActive += activeRuns.length;
  }

  if (verbose && totalActive > 0) {
    console.log(`[VERBOSE] pr-commits: ${totalActive} active workflow run(s) across ${groups.length} commit(s) on PR #${prNumber} (${headActive} on HEAD, ${otherActive} on older commits)`);
  }

  return { groups, totalActive, headActive, otherActive };
}

/**
 * Check that workflow runs for ALL commits on the PR branch have completed.
 *
 * Issue #4048: a run on an OLDER commit that has sat in `queued` with zero jobs
 * for `ghostMinAgeMs` is a "ghost" left behind by a GitHub Actions incident.
 * It will never start and its result could not change the HEAD verdict, so it
 * is reported in `ignoredGhostRuns` instead of keeping the commit pending
 * forever. HEAD runs are never ignored here (see checkCIConsensus).
 *
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @param {boolean} verbose - Whether to log verbose output
 * @param {Function} getWorkflowRunsForSha - Function to get workflow runs for a SHA
 * @param {Object} [options]
 * @param {string} [options.headSha] - PR HEAD SHA (its runs are never treated as ghosts)
 * @param {number} [options.ghostMinAgeMs] - queued-with-no-jobs age that marks a ghost run
 * @param {Function} [options.getJobsCount] - async (runId) => number|null
 * @param {boolean} [options.inspectStaleQueuedRuns] - identify whether all remaining runs are stale and superseded
 * @param {Function} [options.getCommitShas] - injectable getPRCommitShas (tests)
 * @param {number} [options.now]
 * @returns {Promise<{allComplete: boolean, totalCommits: number, pendingCommits: string[], details: Object[], ignoredGhostRuns: Object[], staleQueuedRuns: Object[]}>}
 */
export async function checkAllPRCommitsCI(owner, repo, prNumber, verbose, getWorkflowRunsForSha, options = {}) {
  const { headSha = null, ghostMinAgeMs = null, getJobsCount = null, inspectStaleQueuedRuns = false, getCommitShas = getPRCommitShas, now = Date.now() } = options;
  const shas = await getCommitShas(owner, repo, prNumber, verbose);
  // Confirm the commit list still ends at the HEAD whose checks were verified.
  const canInspectStaleQueue = inspectStaleQueuedRuns && Boolean(headSha) && shas.at(-1) === headSha;

  const details = [];
  const pendingCommits = [];
  const ignoredGhostRuns = [];
  const staleQueuedRuns = [];
  let pendingRunCount = 0;
  for (const sha of shas) {
    // A failed lookup cannot establish that stale queues are the only blocker.
    const runs = await getWorkflowRunsForSha(owner, repo, sha, false, { throwOnError: canInspectStaleQueue });
    // Issue #4258: an out-of-band run (workflow_dispatch, schedule, …) never decides the PR merge state.
    let inProgress = runs.filter(r => r.status !== 'completed' && !isOutOfBandRun(r));
    if (inProgress.length > 0 && sha !== headSha && Number.isFinite(ghostMinAgeMs) && typeof getJobsCount === 'function') {
      const ghosts = await findGhostQueuedRuns(inProgress, { minAgeMs: ghostMinAgeMs, getJobsCount, now });
      if (ghosts.length > 0) {
        const ghostIds = new Set(ghosts.map(run => run.id));
        inProgress = inProgress.filter(run => !ghostIds.has(run.id));
        for (const ghost of ghosts) ignoredGhostRuns.push({ ...ghost, sha });
      }
    }
    if (canInspectStaleQueue && sha !== headSha) {
      for (const run of inProgress) {
        if (run.status !== 'queued') continue;
        const age = queuedForMs(run, now);
        if (age >= SUPERSEDED_QUEUE_GRACE_MS) staleQueuedRuns.push({ ...run, sha, queuedForMs: age });
      }
    }
    pendingRunCount += inProgress.length;
    const complete = inProgress.length === 0;
    details.push({ sha: sha.substring(0, 7), total: runs.length, inProgress: inProgress.length, complete });
    if (!complete) pendingCommits.push(sha.substring(0, 7));
  }

  if (verbose && pendingCommits.length > 0) {
    console.log(`[VERBOSE] pr-commits: ${pendingCommits.length}/${shas.length} commits have in-progress CI: ${pendingCommits.join(', ')}`);
  }
  if (verbose && ignoredGhostRuns.length > 0) {
    console.log(`[VERBOSE] pr-commits: ignoring ${ignoredGhostRuns.length} ghost run(s) on older commits (queued with no jobs for ${formatDuration(Math.min(...ignoredGhostRuns.map(run => run.queuedForMs)))}+): ${ignoredGhostRuns.map(run => `${run.sha.substring(0, 7)} ${run.name} ${run.html_url}`).join('; ')}`);
  }

  return { allComplete: pendingCommits.length === 0, totalCommits: shas.length, pendingCommits, details, ignoredGhostRuns, staleQueuedRuns: staleQueuedRuns.length === pendingRunCount ? staleQueuedRuns : [] };
}

/**
 * Multi-mechanism CI consensus check. Requires Check Runs API, Workflow Runs API,
 * and optionally repo-wide active runs to ALL agree before concluding CI is complete.
 * Issue #1573: Also checks all PR commits' CI (not just head SHA) by default.
 *
 * Issue #4048: the CheckRuns mechanism now applies the same rules as
 * getMergeBlockers, which it used to contradict forever:
 *  - failures from out-of-band workflow runs (workflow_dispatch, schedule, …)
 *    on the HEAD commit are not part of the PR's merge state and are ignored;
 *  - with an authoritative CLEAN/MERGEABLE merge state (#2031) a remaining
 *    raw failure is stale and is ignored too, as long as nothing is pending.
 * HEAD workflow runs stuck in `queued` with no jobs are reported in
 * `mechanisms.workflowRunsAPI.ghostRuns` so the caller can recover them.
 * Issue #4060: AllCommits can also bypass aged queues on superseded commits
 * when HEAD is green and mergeable and those queues are the only blockers.
 *
 * @param {Object} params
 * @param {boolean} [params.checkOlderCommits] - also inspect workflow runs on superseded commits
 * @param {Object} [params.mergeStatus] - checkPRMergeable() result for the same check
 * @param {Function} [params.getWorkflowRunJobsCount] - enables ghost-run detection
 * @param {number} [params.ghostMinAgeMs] - queued-with-no-jobs age that marks a ghost run
 * @returns {Promise<{allAgree: boolean, mechanisms: Object, ciStatus: Object, workflowRuns: Array, reasons: string[]}>}
 */
export async function checkCIConsensus({ owner, repo, prNumber, sha, waitForAllRepoActionsFlag, verbose, getDetailedCIStatus, getWorkflowRunsForSha, checkOlderCommits = true, mergeStatus = null, getWorkflowRunJobsCount = null, ghostMinAgeMs = null, getCommitShas = getPRCommitShas, now = Date.now() }) {
  const ciStatus = await getDetailedCIStatus(owner, repo, prNumber, verbose);
  const headChanged = Boolean(sha && ciStatus.sha && sha !== ciStatus.sha);
  const workflowRuns = headChanged || !sha ? [] : await getWorkflowRunsForSha(owner, repo, sha, verbose, { throwOnError: true });

  let checkRunsOK = !headChanged && Boolean(sha) && (ciStatus.status === 'success' || ciStatus.status === 'no_checks');
  let checkRunsNote = headChanged ? `PR HEAD changed from ${sha} to ${ciStatus.sha}` : null;
  let relevantChecks = [];
  let outOfBandChecks = [];
  // Issue #4258: an action_required check is judged like a failed one: only an out-of-band one is ignored.
  if (!headChanged && sha && !checkRunsOK && (ciStatus.status === 'failure' || ciStatus.status === 'cancelled' || ciStatus.status === 'approval_required')) {
    const partition = partitionOutOfBandChecks(ciStatus.checks, workflowRuns);
    relevantChecks = partition.relevant;
    outOfBandChecks = partition.outOfBand;
    if (relevantChecks.length === 0 && outOfBandChecks.length > 0) {
      checkRunsOK = true;
      checkRunsNote = `ignored ${outOfBandChecks.length} non-passing check(s) from out-of-band workflow runs (${[...new Set(outOfBandChecks.map(check => check.event))].join(', ')})`;
    } else if (ciStatus.status === 'failure' && supersededFailures(ciStatus, mergeStatus) && isAuthoritativeCleanMergeState(mergeStatus) && !ciStatus.hasPending && !ciStatus.hasQueued) {
      checkRunsOK = true;
      checkRunsNote = `GitHub reports the PR CLEAN/MERGEABLE; ignored ${relevantChecks.length} stale non-passing check(s)`;
    }
  }

  // Issue #4258: queued out-of-band runs (e.g. workflow_dispatch runs that never start while
  // GitHub Actions is disabled) are reported, never waited on.
  const { relevant: prRuns, outOfBand: outOfBandRuns } = splitRunsByRelevance(workflowRuns);
  const incompleteRuns = prRuns.filter(r => r.status !== 'completed');
  const ignoredOutOfBandRuns = outOfBandRuns.filter(r => r.status !== 'completed');
  const workflowsOK = incompleteRuns.length === 0;
  const canDetectGhosts = Number.isFinite(ghostMinAgeMs) && typeof getWorkflowRunJobsCount === 'function';
  const getJobsCount = canDetectGhosts ? runId => getWorkflowRunJobsCount(owner, repo, runId, false) : null;
  const headGhostRuns = !workflowsOK && canDetectGhosts ? await findGhostQueuedRuns(incompleteRuns, { minAgeMs: ghostMinAgeMs, getJobsCount, now }) : [];

  let allCommitsInfo = null;
  if (checkOlderCommits && checkRunsOK && workflowsOK && prNumber) {
    // Issue #4060: only bypass stale queues with passing checks and a clean merge state for this HEAD.
    const inspectStaleQueuedRuns = !waitForAllRepoActionsFlag && ciStatus.status === 'success' && ciStatus.sha === sha && mergeStatus?.headSha === sha && isAuthoritativeCleanMergeState(mergeStatus) && !mergeStatus.isDraft;
    allCommitsInfo = await checkAllPRCommitsCI(owner, repo, prNumber, verbose, getWorkflowRunsForSha, { headSha: sha, ghostMinAgeMs: canDetectGhosts ? ghostMinAgeMs : null, getJobsCount, inspectStaleQueuedRuns, getCommitShas, now });
  }
  const ignoredStaleQueuedRuns = allCommitsInfo?.staleQueuedRuns ?? [];
  const allCommitsOK = !allCommitsInfo || allCommitsInfo.allComplete || ignoredStaleQueuedRuns.length > 0;
  const pendingCommits = allCommitsOK ? [] : allCommitsInfo.pendingCommits;

  // When enabled, block on ANY active CI/CD run in the repository regardless of branch.
  // This ensures safety when CI/CD pipelines interact or depend on each other.
  let repoOK = true;
  let repoInfo = null;
  if (waitForAllRepoActionsFlag && !headChanged) {
    repoInfo = await getAllActiveRepoRuns(owner, repo, verbose);
    repoOK = !repoInfo.hasActiveRuns;
  }

  const allAgree = checkRunsOK && workflowsOK && allCommitsOK && repoOK;
  const mechanisms = {
    checkRunsAPI: { complete: checkRunsOK, status: headChanged ? 'head_changed' : ciStatus.status, note: checkRunsNote, relevantChecks, outOfBandChecks },
    workflowRunsAPI: { complete: workflowsOK, total: workflowRuns.length, inProgress: incompleteRuns.length, ghostRuns: headGhostRuns, ignoredOutOfBandRuns },
    allCommitsCI: allCommitsInfo ? { complete: allCommitsOK, totalCommits: allCommitsInfo.totalCommits, pendingCommits, ignoredGhostRuns: allCommitsInfo.ignoredGhostRuns, ignoredStaleQueuedRuns } : { skipped: true },
    repoActions: repoInfo ? { complete: repoOK, count: repoInfo.count } : { skipped: true },
  };
  const reasons = allAgree ? [] : describeConsensusDisagreement(mechanisms);

  if (verbose) {
    const repoLabel = waitForAllRepoActionsFlag ? `${repoOK}(${repoInfo?.count ?? 0} active)` : 'skip';
    const commitsLabel = allCommitsInfo ? `${allCommitsOK}(${allCommitsInfo.totalCommits} commits${pendingCommits.length > 0 ? `, ${pendingCommits.length} pending` : ''}${allCommitsInfo.ignoredGhostRuns.length ? `, ${allCommitsInfo.ignoredGhostRuns.length} ghost run(s) ignored` : ''}${ignoredStaleQueuedRuns.length ? `, ${ignoredStaleQueuedRuns.length} stale queued run(s) ignored` : ''})` : 'skip';
    for (const run of ignoredStaleQueuedRuns) {
      console.log(`[VERBOSE] consensus: ignoring ${run.name} (${run.id}) on superseded commit ${run.sha.substring(0, 7)}, queued for ${formatDuration(run.queuedForMs)} ${run.html_url || ''}`.trimEnd());
    }
    console.log(`[VERBOSE] consensus: CheckRuns=${checkRunsOK}(${ciStatus.status}${checkRunsNote ? `; ${checkRunsNote}` : ''}), WorkflowRuns=${workflowsOK}(${workflowRuns.length}${incompleteRuns.length ? `, ${incompleteRuns.length} not completed` : ''}${headGhostRuns.length ? `, ${headGhostRuns.length} ghost` : ''}), AllCommits=${commitsLabel}, RepoActions=${repoLabel} → ${allAgree ? 'AGREE' : 'DISAGREE'}`);
    for (const check of outOfBandChecks) console.log(`[VERBOSE] consensus:   out-of-band ${check.event} check ignored: ${check.name} [${check.conclusion || check.status}] ${check.html_url || ''}`);
    for (const run of ignoredOutOfBandRuns) console.log(`[VERBOSE] consensus:   out-of-band ${run.event} run ignored: ${run.name} [${run.status}] ${run.html_url || ''}`);
  }
  return { allAgree, mechanisms, ciStatus, workflowRuns, reasons };
}
