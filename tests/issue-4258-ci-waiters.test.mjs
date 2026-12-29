/**
 * @hive-mind-test-suite default
 *
 * Issue #4258: every CI waiter stops instead of polling forever when CI cannot
 * report (GitHub Actions disabled, a run waiting for approval, runs that never
 * start) and ignores out-of-band runs (workflow_dispatch, schedule, …).
 *
 * Replays G-Ivan-A/mango_ba_prompts PR #520: three `workflow_dispatch` runs on
 * the HEAD commit, `queued` with 0 jobs, while Actions was disabled.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForCommitCI } from '../src/lib/github/merge/ci.mjs';
import { waitForBranchCI } from '../src/lib/github/merge/ci-wait.mjs';
import { selectPendingRuns, waitForDefaultBranchCi } from '../src/lib/github/fix/ci-wait.mjs';
import { evaluateBranchCIHealth } from '../src/lib/github/ci/branch-ci-health.mjs';
import { checkWorkflowApprovalStatus } from '../src/lib/github/repositories/contributing-guidelines.mjs';
import { checkCIConsensus } from '../src/lib/github/merge/repo-actions.mjs';
import { RUN_KINDS, decideGhostRunStop } from '../src/lib/github/ci/ci-unstarted-runs.mjs';
import { createStuckCiMonitor } from '../src/lib/github/merge/auto-merge-stuck-ci.mjs';
import { ACTIONS_STATES } from '../src/lib/github/ci/actions-availability.mjs';
import { CI_STOP_REASONS, TERMINAL_CI_BLOCKER_TYPES, buildActionsDisabledBlocker, buildApprovalRequiredBlocker, findTerminalCiBlocker } from '../src/ci-state/lib/decision.mjs';
import { describeStopReason } from '../src/lib/automation/automation-stop-reporting.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mangoDir = join(root, 'dev/log/issues/4258/pulls/4259/github/mango_ba_prompts');
const mangoRaw = JSON.parse(readFileSync(join(mangoDir, 'actions-runs-pr-520-head.json'), 'utf8')).workflow_runs;
const HEAD = mangoRaw[0].head_sha;
/** The run shape getWorkflowRunsForSha returns. */
const mangoRuns = mangoRaw.map(run => ({ id: run.id, name: run.name, status: run.status, conclusion: run.conclusion, event: run.event, html_url: run.html_url, createdAt: run.created_at, runStartedAt: run.run_started_at || null, workflow_id: run.workflow_id, head_branch: run.head_branch, head_sha: run.head_sha }));
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const disabled = async () => ({ state: ACTIONS_STATES.DISABLED, source: 'actions-page-404', evidence: [] });
const quiet = async fn => {
  const saved = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  console.log = console.warn = console.error = (...args) => lines.push(args.join(' '));
  try {
    return { result: await fn(), lines };
  } finally {
    Object.assign(console, saved);
  }
};

// ---------------------------------------------------------------- /merge: waitForCommitCI

test('waitForCommitCI: action_required (status and conclusion) stops with approval_required at once', async () => {
  for (const run of [
    { id: 1, name: 'CI', event: 'push', status: 'action_required', conclusion: null },
    { id: 1, name: 'CI', event: 'push', status: 'completed', conclusion: 'action_required' },
  ]) {
    let polls = 0;
    const { result } = await quiet(() =>
      waitForCommitCI('o', 'r', HEAD, {
        pollInterval: 1,
        getRuns: async () => (polls++, [run]),
        findTerminalBlocker: async ({ runs }) => ({ blocker: runs.some(item => item.status === 'action_required' || item.conclusion === 'action_required') ? buildApprovalRequiredBlocker({ owner: 'o', repo: 'r', runs }) : null }),
      })
    );
    assert.equal(result.status, 'approval_required');
    assert.equal(result.success, false);
    assert.equal(polls, 1);
  }
});

test('waitForCommitCI: Actions disabled stops with actions_disabled; queued out-of-band runs are not waited for', async () => {
  const seen = [];
  const { result } = await quiet(() =>
    waitForCommitCI('G-Ivan-A', 'mango_ba_prompts', HEAD, {
      pollInterval: 1,
      getRuns: async () => mangoRuns,
      findTerminalBlocker: async params => (seen.push(params), { blocker: buildActionsDisabledBlocker({ owner: 'G-Ivan-A', repo: 'mango_ba_prompts' }), actions: { state: ACTIONS_STATES.DISABLED } }),
    })
  );
  assert.equal(result.status, 'actions_disabled');
  assert.match(result.error, /GitHub Actions is disabled/);
  assert.equal(result.runs.length, 0, 'workflow_dispatch runs are not the commit CI');
  assert.equal(seen[0].probeActions, true, 'nothing started, so Actions is probed');

  // Actions enabled: the dispatch runs are ignored and the wait ends with no_runs after 10 polls.
  let polls = 0;
  const enabled = await quiet(() => waitForCommitCI('o', 'r', HEAD, { pollInterval: 1, getRuns: async () => (polls++, mangoRuns), findTerminalBlocker: async () => ({ blocker: null, actions: { state: ACTIONS_STATES.ENABLED } }) }));
  assert.equal(enabled.result.status, 'no_runs');
  assert.equal(polls, 10);
});

test('waitForCommitCI: startup_failure is a failure, not a pending run', async () => {
  const { result } = await quiet(() => waitForCommitCI('o', 'r', HEAD, { pollInterval: 1, getRuns: async () => [{ id: 1, name: 'CI', event: 'push', status: 'completed', conclusion: 'startup_failure' }], findTerminalBlocker: async () => ({ blocker: null }) }));
  assert.equal(result.status, 'failure');
  assert.equal(result.failedRuns.length, 1);
});

// ---------------------------------------------------------------- /merge: waitForBranchCI

test('waitForBranchCI: queued runs on a repository whose Actions are disabled end the wait', async () => {
  const active = { hasActiveRuns: true, count: 1, runs: [{ id: 5, name: 'CI', event: 'push', status: 'queued' }] };
  const { result } = await quiet(() => waitForBranchCI('o', 'r', 'main', { pollInterval: 1, timeout: 60_000, getActiveRuns: async () => active, probeActions: disabled }));
  assert.equal(result.success, false);
  assert.equal(result.actionsDisabled, true);
  assert.match(result.error, /Manual action required/);
});

test('waitForBranchCI: queued out-of-band runs are ignored; an in_progress one is waited for', async () => {
  const { result } = await quiet(() => waitForBranchCI('G-Ivan-A', 'mango_ba_prompts', 'main', { pollInterval: 1, getActiveRuns: async () => ({ hasActiveRuns: true, count: 3, runs: mangoRuns }), probeActions: () => assert.fail('nothing to wait for, nothing to probe') }));
  assert.equal(result.success, true);
  assert.equal(result.waitedForRuns, false);

  let polls = 0;
  const running = [{ ...mangoRuns[0], status: 'in_progress' }];
  const waited = await quiet(() => waitForBranchCI('o', 'r', 'main', { pollInterval: 1, getActiveRuns: async () => (++polls < 3 ? { hasActiveRuns: true, count: 1, runs: running } : { hasActiveRuns: false, count: 0, runs: [] }), probeActions: () => assert.fail('a started run proves Actions is enabled') }));
  assert.equal(waited.result.waitedForRuns, true);
  assert.equal(polls, 3);
});

// ---------------------------------------------------------------- /fix: waitForDefaultBranchCi

const fakeRun = snapshot => async (_command, args) => {
  const endpoint = args[1] || '';
  if (endpoint.includes('/actions/workflows')) return { code: 0, stdout: JSON.stringify([{ workflows: [{ id: 1, name: 'CI', state: 'active' }] }]), stderr: '' };
  if (endpoint.includes('/actions/runs')) return { code: 0, stdout: JSON.stringify({ workflow_runs: snapshot }), stderr: '' };
  return { code: 1, stdout: '', stderr: 'unexpected' };
};
const repository = { owner: 'o', repo: 'r', fullName: 'o/r' };

test('waitForDefaultBranchCi: queued runs + Actions disabled → actions_disabled, no timeout wait', async () => {
  const result = await waitForDefaultBranchCi({ repository, branch: 'main', run: fakeRun([{ id: 1, name: 'CI', workflow_id: 1, event: 'push', status: 'queued' }]), warn: () => {}, timeoutMs: HOUR, sleep: () => assert.fail('no sleep'), probeActions: disabled });
  assert.equal(result.outcome, 'actions_disabled');
  assert.match(result.message, /GitHub Actions is disabled for o\/r/);
  assert.equal(result.polls, 1);
});

test('waitForDefaultBranchCi: queued out-of-band runs are not pending CI (idle at once)', async () => {
  const runs = mangoRaw.map(run => ({ ...run, workflow_id: 1 }));
  assert.deepEqual(selectPendingRuns(runs), []);
  const result = await waitForDefaultBranchCi({ repository, branch: 'main', run: fakeRun(runs), warn: () => {}, timeoutMs: HOUR, sleep: () => assert.fail('no sleep'), probeActions: () => assert.fail('no probe') });
  assert.equal(result.outcome, 'idle');
});

// ---------------------------------------------------------------- branch health

test('evaluateBranchCIHealth: out-of-band runs are ignored, an approval run is neither pending nor failed', async () => {
  const commits = [{ sha: HEAD, parent: null, date: '2026-01-01T00:00:00Z' }];
  const logs = [];
  const result = await evaluateBranchCIHealth({ branch: 'main', commits, now: Date.parse('2026-12-09T00:00:00Z'), log: line => logs.push(line), getRuns: async () => [...mangoRuns, { id: 9, name: 'CI', event: 'push', status: 'completed', conclusion: 'success' }] });
  assert.equal(result.healthy, true);
  assert.equal(result.pending, false, 'queued workflow_dispatch runs do not hold the merge');
  assert.ok(logs.some(line => /Ignoring 3 out-of-band run/.test(line)));

  const approval = await evaluateBranchCIHealth({ branch: 'main', commits, now: Date.parse('2026-12-09T00:00:00Z'), log: line => logs.push(line), getRuns: async () => [{ id: 9, name: 'CI', event: 'push', status: 'action_required', conclusion: null, html_url: 'u' }] });
  assert.equal(approval.pending, false);
  assert.equal(approval.healthy, true);
  assert.ok(logs.some(line => /waits for a maintainer's approval/.test(line)));
});

// ---------------------------------------------------------------- contributing guidelines

test('checkWorkflowApprovalStatus: reads the HEAD commit runs; status or conclusion action_required; out-of-band ignored', async () => {
  const calls = [];
  const result = await checkWorkflowApprovalStatus('o', 'r', {
    prNumber: 7,
    resolveHeadSha: async (_o, _r, number) => (calls.push(`pr:${number}`), HEAD),
    listRuns: async (_o, _r, sha) => (
      calls.push(`runs:${sha}`),
      [
        { id: 1, name: 'CI', event: 'pull_request', status: 'action_required', conclusion: null },
        { id: 2, name: 'Lint', event: 'pull_request', status: 'completed', conclusion: 'action_required' },
        { id: 3, name: 'Dispatch', event: 'workflow_dispatch', status: 'completed', conclusion: 'action_required' },
        { id: 4, name: 'Test', event: 'pull_request', status: 'completed', conclusion: 'success' },
      ]
    ),
  });
  assert.deepEqual(calls, ['pr:7', `runs:${HEAD}`]);
  assert.equal(result.hasApprovalRequired, true);
  assert.deepEqual(
    result.runs.map(run => run.id),
    [1, 2]
  );
  assert.equal(result.totalRuns, 3);
  const none = await checkWorkflowApprovalStatus('o', 'r', { sha: HEAD, listRuns: async () => mangoRuns });
  assert.equal(none.hasApprovalRequired, false);
  assert.equal(none.totalRuns, 0);
});

// ---------------------------------------------------------------- consensus

test('checkCIConsensus: no_checks + queued workflow_dispatch runs agree; the runs are reported as ignored', async () => {
  const consensus = await checkCIConsensus({ owner: 'o', repo: 'r', prNumber: 520, sha: HEAD, verbose: false, checkOlderCommits: false, getDetailedCIStatus: async () => ({ status: 'no_checks', sha: HEAD, checks: [] }), getWorkflowRunsForSha: async () => mangoRuns });
  assert.equal(consensus.allAgree, true);
  assert.equal(consensus.mechanisms.workflowRunsAPI.ignoredOutOfBandRuns.length, 3);
  const pr = await checkCIConsensus({ owner: 'o', repo: 'r', prNumber: 520, sha: HEAD, verbose: false, checkOlderCommits: false, getDetailedCIStatus: async () => ({ status: 'no_checks', sha: HEAD, checks: [] }), getWorkflowRunsForSha: async () => [{ ...mangoRuns[0], event: 'pull_request' }] });
  assert.equal(pr.allAgree, false, 'a queued pull_request run is the PR CI');
});

// ---------------------------------------------------------------- stuck-CI monitor (watch loop)

const createMonitor = ({ runs, clock, config = {} }) => {
  const lines = [];
  const posted = [];
  const calls = [];
  const monitor = createStuckCiMonitor({
    owner: 'o',
    repo: 'r',
    prNumber: 520,
    log: async line => lines.push(line),
    formatAligned: (icon, label, text) => `${icon} ${label} ${text}`,
    postComment: async ({ body }) => posted.push(body),
    getWorkflowRunsForSha: async () => runs,
    getWorkflowRunJobsCount: async () => 0,
    cancelWorkflowRun: async (_o, _r, id) => (calls.push(`cancel:${id}`), { success: true }),
    rerunWorkflowRun: async (_o, _r, id) => (calls.push(`rerun:${id}`), { success: true }),
    config: { queuedMinutes: 30, rerunAttempts: 0, disagreeNoticeChecks: 3, pendingStopMinutes: 60, ...config },
    statusDeps: { fetchImpl: async () => ({ ok: true, json: async () => ({ status: { indicator: 'none' }, components: [], incidents: [] }) }), cacheMs: 0 },
    now: () => clock.now,
  });
  return { monitor, lines, posted, calls };
};

test('stuck-CI monitor: the mango dispatch runs are logged once and never waited on, cancelled or re-run', async () => {
  const clock = { now: Date.parse(mangoRaw[0].created_at) + 5 * HOUR };
  const { monitor, lines, posted, calls } = createMonitor({ runs: mangoRuns, clock });
  for (let check = 0; check < 3; check++) {
    const decision = await monitor.onPendingWorkflowRuns({ sha: HEAD });
    assert.equal(decision.action, 'none');
    clock.now += 5 * MINUTE;
  }
  assert.equal(lines.filter(line => line.includes('Ignoring out-of-band run:')).length, 3, 'one line per run, logged once');
  assert.deepEqual(calls, []);
  assert.deepEqual(posted, []);
});

test('stuck-CI monitor: a PR run queued with 0 jobs past the stop limit ends the watch with ci_not_started', async () => {
  const created = Date.parse('2026-12-09T10:00:00Z');
  const clock = { now: created + 31 * MINUTE };
  const run = { id: 77, name: 'CI', status: 'queued', conclusion: null, event: 'pull_request', html_url: 'https://github.com/o/r/actions/runs/77', createdAt: new Date(created).toISOString(), runStartedAt: null };
  const { monitor, calls } = createMonitor({ runs: [run], clock });
  let decision;
  for (let check = 0; check < 30; check++) {
    decision = await monitor.onPendingWorkflowRuns({ sha: HEAD });
    if (decision.action === 'stop') break;
    clock.now += 5 * MINUTE;
  }
  assert.equal(decision.action, 'stop');
  assert.equal(decision.reason, 'ci_not_started');
  assert.match(decision.message, /GitHub Actions may be disabled/);
  assert.ok(clock.now - created <= 65 * MINUTE, 'stops at the pendingStopMinutes limit, not at the 24 h watch timeout');
  assert.deepEqual(calls, [], 'rerunAttempts=0: nothing is cancelled');
  assert.match(describeStopReason('ci_not_started').detail, /disabled/);
});

test('decideGhostRunStop: bounded, and never while a re-trigger is in flight or a run is running', () => {
  const ghost = { kind: RUN_KINDS.GHOST_QUEUED, ageMs: 2 * HOUR, status: 'queued', name: 'CI', jobsCount: 0 };
  const config = { pendingStopMinutes: 60 };
  assert.equal(decideGhostRunStop({ runs: [ghost], ghostRuns: [ghost], config }).action, 'stop');
  assert.equal(decideGhostRunStop({ runs: [ghost], ghostRuns: [ghost], config, ghostAction: 'retrigger' }).action, 'none');
  assert.equal(decideGhostRunStop({ runs: [ghost], ghostRuns: [ghost], config, awaitingRerun: 1 }).action, 'none');
  assert.equal(decideGhostRunStop({ runs: [ghost, { kind: RUN_KINDS.RUNNING }], ghostRuns: [ghost], config }).action, 'none');
  assert.equal(decideGhostRunStop({ runs: [ghost], ghostRuns: [{ ...ghost, ageMs: 10 * MINUTE }], config }).action, 'none');
  assert.equal(decideGhostRunStop({ runs: [ghost], ghostRuns: [ghost], config: { pendingStopMinutes: 0 } }).action, 'none', '0 disables the stop');
});

// ---------------------------------------------------------------- streaming vs restart parity

test('parity: the streaming handler and the restart loop treat the same blockers as terminal', () => {
  const autoMerge = readFileSync(join(root, 'src/lib/github/merge/auto-merge.mjs'), 'utf8');
  const bidirectional = readFileSync(join(root, 'src/lib/github/comments/bidirectional-interactive.mjs'), 'utf8');
  const helpers = readFileSync(join(root, 'src/lib/github/merge/auto-merge-helpers.mjs'), 'utf8');
  assert.match(autoMerge, /const terminalCiBlocker = await logTerminalCiBlocker\(blockers, 'auto-restart-until-mergeable'\);/, 'the restart loop asks for a terminal CI blocker');
  assert.match(autoMerge, /if \(terminalCiBlocker\) return await stopWatch\(terminalCiBlocker\.type/, 'the restart loop stops on it');
  assert.match(helpers, /const blocker = findTerminalCiBlocker\(blockers\);/, 'the helper uses the shared decision');
  assert.match(bidirectional, /import \{ TERMINAL_CI_BLOCKER_TYPES \} from '\.\.\/\.\.\/\.\.\/ci-state\/lib\/decision\.mjs'/);
  assert.match(bidirectional, /TERMINAL_CI_BLOCKER_TYPES\.includes\(b\.type\)/, 'the streaming handler forwards a terminal CI blocker');
  assert.match(bidirectional, /b\.type !== 'billing_limit'/, 'the streaming handler forwards a billing limit');
  assert.deepEqual([...TERMINAL_CI_BLOCKER_TYPES].sort(), [CI_STOP_REASONS.ACTIONS_DISABLED, CI_STOP_REASONS.APPROVAL_REQUIRED, CI_STOP_REASONS.RUNNER_CAPACITY].sort());
  // Both consume getMergeBlockers; a blocker is terminal for one exactly when it is for the other.
  for (const type of ['ci_failure', 'ci_pending', 'no_checks', 'not_mergeable', ...TERMINAL_CI_BLOCKER_TYPES]) {
    const restartStops = findTerminalCiBlocker([{ type }]) !== null;
    assert.equal(restartStops, TERMINAL_CI_BLOCKER_TYPES.includes(type), type);
  }
});
