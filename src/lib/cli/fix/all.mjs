/** Bounded maintenance over the same issue and solve paths as the individual modes (#4458). */
import { summarizeCheckStates } from '../../../ci-state/lib/states.mjs';
import { BRANCH_CI_START_GRACE_MS } from '../../github/ci/branch-ci-health.mjs';
import { FIX_CI_WAIT_POLL_INTERVAL_MS, isIgnoredQueuedRun, isPendingRun } from '../../github/fix/ci-wait.mjs';
import { listOpenDependabotPullRequests } from '../../github/fix/dependabot-merge.mjs';
import { getHeadChecks, getLatestCommit, runCommand } from '../../github/fix/github.mjs';
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { FIX_MODE_CI_CD, FIX_MODE_UPDATE_ALL_DEPENDENCIES } from './args.mjs';
import { buildCiCdIssueBody } from './ci-cd.mjs';
import { prepareCiCdIssue } from './ci-cd-issue.mjs';
import { appliedUpgrades } from './applied-upgrades.mjs';

const LIMIT = 3;

// The usual /fix wait only asks if CI is idle. For --all, all latest active
// workflow runs must pass, including workflows last triggered below HEAD.
// Also check external checks and commit statuses that have no Actions run.
export async function inspectCi(parsed, { run = runCommand, now = Date.now, sleep = interruptibleDelay, log = console.log } = {}) {
  const { repository } = parsed;
  const deadline = now() + parsed.ciWaitTimeoutMinutes * 60000;
  for (;;) {
    const draft = await prepareCiCdIssue({ repository, run, log });
    const { commit, defaultBranch, workflowDataComplete } = draft;
    if (!defaultBranch || !commit?.sha || !workflowDataComplete) throw new Error('Could not verify default-branch CI/CD. Check repository and workflow read permissions.');
    // The exact-commit fallback can include a topic branch at the same SHA.
    const runs = draft.runs.filter(item => !item.head_branch || item.head_branch === defaultBranch);
    const external = await getHeadChecks(repository, commit.sha, run);
    const checks = [...runs.filter(item => !isPendingRun(item) || !isIgnoredQueuedRun(item)), ...external];
    if (external.length || runs.length !== draft.runs.length) {
      draft.runs = [...runs, ...external];
      draft.body = buildCiCdIssueBody(draft);
    }
    const summary = summarizeCheckStates(checks);
    // A merge may be visible before its push workflows. Allow registration
    // time, then retain branch history for release bumps that trigger no CI.
    const registering = now() - Date.parse(commit.date) < BRANCH_CI_START_GRACE_MS && !runs.some(item => item.head_sha === commit.sha && (!item.event || item.event === 'push'));
    log(`/fix --all: ${defaultBranch} at ${commit.sha.slice(0, 7)}: ${summary.status} (${checks.length} checks)${registering ? ', waiting for CI registration' : ''}`);
    // A release bump or a concurrent merge may have advanced the branch
    // during the workflow queries. Never authorize updates on stale evidence.
    const latest = await getLatestCommit(repository, defaultBranch, run, console.warn);
    if (!latest?.sha) throw new Error('Could not confirm the latest default-branch commit.');
    if (latest.sha === commit.sha && !registering && !checks.some(isPendingRun)) {
      const green = summary.allPassed && checks.every(item => item.status === 'completed');
      return { draft, green };
    }
    if (parsed.dryRun || !parsed.runSolve) return { draft, green: false };
    const remaining = deadline - now();
    if (!parsed.waitForCi || remaining <= 0) throw new Error('CI/CD is still pending. Cannot verify a green default branch.');
    await sleep(Math.min(FIX_CI_WAIT_POLL_INTERVAL_MS, remaining));
  }
}

export async function runFixAll(parsed, execute, { inspect = inspectCi, list = listOpenDependabotPullRequests, upgrades = appliedUpgrades, latest = getLatestCommit, log = console.log } = {}) {
  const { repository } = parsed;
  const preview = parsed.dryRun || !parsed.runSolve;
  async function repair(phase) {
    for (let attempt = 0; ; attempt++) {
      const { green, draft } = await inspect(parsed);
      if (green) return draft;
      if (attempt === LIMIT) throw new Error(`${phase} CI/CD is not green after ${LIMIT} repair attempts.`);
      log(`/fix --all: ${phase} CI/CD repair ${attempt + 1}/${LIMIT}`);
      await execute(FIX_MODE_CI_CD, draft);
      if (preview) return null;
    }
  }

  const initial = await repair('Initial');
  if (!initial && !parsed.dryRun) return;
  if (preview) {
    if (parsed.dryRun) log('/fix --all: preview only. Updates require green CI/CD and are followed by another CI/CD check.');
    await execute(FIX_MODE_UPDATE_ALL_DEPENDENCIES);
    return;
  }

  let before = initial.commit.sha;
  let updateError;
  try {
    for (let attempt = 1; attempt <= LIMIT; attempt++) {
      log(`/fix --all: dependency update ${attempt}/${LIMIT}`);
      await execute(FIX_MODE_UPDATE_ALL_DEPENDENCIES);
      const open = parsed.mergeDependabotPrs ? await list(repository) : [];
      let changes = [];
      if (parsed.repeatOnMajorMinor) {
        const after = await latest(repository, initial.defaultBranch, runCommand, console.warn);
        if (!after?.sha) throw new Error('Cannot determine the commit after updating dependencies.');
        changes = await upgrades(repository, before, after.sha);
        before = after.sha;
      }
      if (parsed.mergeDependabotPrs) log(`/fix --all: ${open.length} open Dependabot PRs`);
      if (changes.length) log(`/fix --all: ${changes.length} applied major/minor upgrades (${changes.slice(0, 5).join(', ')})`);
      if (!open.length && !changes.length) break;
      if (attempt === LIMIT) log('/fix --all: reached the dependency update limit. Proceeding to final CI/CD.');
      if (attempt === LIMIT && open.length) throw new Error(`Dependabot PRs still open after ${LIMIT} passes: ${open.map(pr => '#' + pr.number).join(', ')}`);
    }
  } catch (error) {
    // The updater can land merges before its solve or follow-up probe fails.
    updateError = error;
    log(`/fix --all: ${error.message}. Checking CI/CD after partial updates.`);
  }
  try {
    await repair('Final');
  } catch (error) {
    if (updateError) throw new AggregateError([updateError, error], `Dependency update failed: ${updateError.message}. Final repair failed: ${error.message}`, { cause: error });
    throw error;
  }
  if (updateError) throw updateError;
  log('/fix --all: maintenance finished with green CI/CD.');
}
