/**
 * @hive-mind-test-suite default
 *
 * Issue #4258: the shared CI-state module (src/ci-state).
 *
 * Production case: G-Ivan-A/mango_ba_prompts PR #520. GitHub Actions was
 * disabled, the PR had no checks (`no_checks`) and three `workflow_dispatch`
 * runs on the HEAD commit stayed `queued` with 0 jobs. The watch loop polled
 * until a human merged the PR. The data is replayed from
 * dev/log/issues/4258/pulls/4259/github/mango_ba_prompts.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTIONS_STATES, probeActionsAvailability, probePublicActionsPages } from '../src/lib/github/ci/actions-availability.mjs';
import { analyzeWorkflowFiles, eventTriggersForPullRequest, parseWorkflowTriggers } from '../src/ci-state/lib/workflow-triggers.mjs';
import { filterPatternToRegExp, pathFiltersAllow, refFiltersAllow } from '../src/ci-state/lib/filter-pattern.mjs';
import { CHECK_STATES, classifyCheckState, isApprovalRequired, summarizeCheckStates, summarizeRunStates } from '../src/ci-state/lib/states.mjs';
import { CI_STOP_REASONS, assessCiReachability, buildActionsDisabledMessage, findTerminalCiBlocker } from '../src/ci-state/lib/decision.mjs';
import { assessActionsForPullRequest, findTerminalCommitCiBlocker } from '../src/ci-state/lib/pull-request-ci.mjs';
import * as ciState from '../src/ci-state/index.mjs';
import { STOP_REASONS, describeStopReason, formatAutomationStopLogLine, AUTOMATION_STOP_LOG_MESSAGE_PREFIX } from '../src/lib/automation/automation-stop-reporting.mjs';
import { buildCiStopSectionFromLog, parseCiStopFromLog } from '../src/lib/telegram/ci-stop-telegram.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mangoDir = join(root, 'dev/log/issues/4258/pulls/4259/github/mango_ba_prompts');
const mangoRuns = JSON.parse(readFileSync(join(mangoDir, 'actions-runs-pr-520-head.json'), 'utf8')).workflow_runs;
const mangoWorkflows = readdirSync(join(mangoDir, 'workflows')).map(name => ({ name, path: `.github/workflows/${name}`, content: readFileSync(join(mangoDir, 'workflows', name), 'utf8') }));
const mangoPr = { baseRef: 'main', headRef: 'issue-518-c960dcf3871c', isFork: false, changedFiles: ['CHANGELOG.md', 'docs/report/2026-12-09-bcreq-agent-management-report.md'] };

/** A fake `gh api` caller keyed by path. */
const ghApiFrom = answers => async path => answers[path] || { ok: false, status: 404 };
/** A fake fetch keyed by URL: `{ status, body }`. */
const fetchFrom = pages => async url => {
  const page = pages[url];
  if (!page) throw new Error(`unexpected fetch ${url}`);
  return { status: page.status, text: async () => page.body || '' };
};
const REPO_PAGE_WITH_ACTIONS = '<a data-tab-item="code"></a><a data-tab-item="issues"></a><a data-tab-item="actions"></a>';
const REPO_PAGE_WITHOUT_ACTIONS = '<a data-tab-item="code"></a><a data-tab-item="issues"></a>';
const FORBIDDEN = { ok: false, status: 403 };
const PUBLIC_REPO = { ok: true, status: 200, data: { private: false, visibility: 'public', has_actions: null } };

// ---------------------------------------------------------------- Actions availability

test('probe: actions/permissions {enabled:false} is decisive (admin token)', async () => {
  const result = await probeActionsAvailability({ owner: 'o', repo: 'r', cache: null, ghApi: ghApiFrom({ 'repos/o/r/actions/permissions': { ok: true, status: 200, data: { enabled: false, allowed_actions: 'all' } } }), fetchImpl: () => assert.fail('no web probe needed') });
  assert.equal(result.state, ACTIONS_STATES.DISABLED);
  assert.equal(result.source, 'actions-permissions');
});

test('probe: actions/permissions {enabled:true} is enabled', async () => {
  const result = await probeActionsAvailability({ owner: 'o', repo: 'r', cache: null, ghApi: ghApiFrom({ 'repos/o/r/actions/permissions': { ok: true, status: 200, data: { enabled: true } } }) });
  assert.equal(result.state, ACTIONS_STATES.ENABLED);
});

test('probe: 403 on actions/permissions, then a 404 on /actions means disabled (mango case)', async () => {
  const result = await probeActionsAvailability({
    owner: 'G-Ivan-A',
    repo: 'mango_ba_prompts',
    runs: mangoRuns,
    cache: null,
    ghApi: ghApiFrom({ 'repos/G-Ivan-A/mango_ba_prompts/actions/permissions': FORBIDDEN, 'repos/G-Ivan-A/mango_ba_prompts': PUBLIC_REPO }),
    fetchImpl: fetchFrom({ 'https://github.com/G-Ivan-A/mango_ba_prompts': { status: 200, body: REPO_PAGE_WITHOUT_ACTIONS }, 'https://github.com/G-Ivan-A/mango_ba_prompts/actions': { status: 404 } }),
  });
  assert.equal(result.state, ACTIONS_STATES.DISABLED);
  assert.equal(result.source, 'actions-page-404');
  assert.ok(result.evidence.some(line => line.includes('actions/permissions → 403')));
});

test('probe: 403, /actions unreachable, a queued run page answers 404 → disabled', async () => {
  const result = await probePublicActionsPages({
    owner: 'o',
    repo: 'r',
    runs: [{ status: 'queued', html_url: 'https://github.com/o/r/actions/runs/1' }],
    fetchImpl: async url => {
      if (url === 'https://github.com/o/r') return { status: 200, text: async () => REPO_PAGE_WITH_ACTIONS };
      if (url.endsWith('/actions')) throw new Error('ECONNRESET');
      return { status: 404, text: async () => '' };
    },
  });
  assert.equal(result.state, ACTIONS_STATES.DISABLED);
  assert.equal(result.source, 'run-page-404');
});

test('probe: 403, /actions unreachable, no Actions tab on the repository page → disabled', async () => {
  const result = await probePublicActionsPages({
    owner: 'o',
    repo: 'r',
    fetchImpl: async url => {
      if (url === 'https://github.com/o/r') return { status: 200, text: async () => REPO_PAGE_WITHOUT_ACTIONS };
      throw new Error('timeout');
    },
  });
  assert.equal(result.state, ACTIONS_STATES.DISABLED);
  assert.equal(result.source, 'no-actions-tab');
});

test('probe: public pages and historical runs after a merge cannot confirm availability, private pages stay unknown', async () => {
  const publicPages = await probeActionsAvailability({
    owner: 'G-Ivan-A',
    repo: 'mango_ba_prompts',
    runs: mangoRuns,
    cache: null,
    ghApi: ghApiFrom({ 'repos/G-Ivan-A/mango_ba_prompts/actions/permissions': FORBIDDEN, 'repos/G-Ivan-A/mango_ba_prompts': PUBLIC_REPO }),
    fetchImpl: fetchFrom({ 'https://github.com/G-Ivan-A/mango_ba_prompts': { status: 200, body: REPO_PAGE_WITH_ACTIONS }, 'https://github.com/G-Ivan-A/mango_ba_prompts/actions': { status: 200 }, [mangoRuns[0].html_url]: { status: 200 } }),
  });
  assert.equal(publicPages.state, ACTIONS_STATES.UNKNOWN);
  const unknown = await probeActionsAvailability({ owner: 'o', repo: 'p', cache: null, ghApi: ghApiFrom({ 'repos/o/p/actions/permissions': FORBIDDEN, 'repos/o/p': { ok: true, status: 200, data: { private: true } } }), fetchImpl: () => assert.fail('private pages are not probed') });
  assert.equal(unknown.state, ACTIONS_STATES.UNKNOWN);
});

test('probe: has_actions=false is disabled, and results are cached per repository', async () => {
  let calls = 0;
  const cache = new Map();
  const ghApi = async path => {
    calls += 1;
    return path.endsWith('/permissions') ? FORBIDDEN : { ok: true, status: 200, data: { has_actions: false } };
  };
  const first = await probeActionsAvailability({ owner: 'o', repo: 'r', cache, ghApi });
  const second = await probeActionsAvailability({ owner: 'O', repo: 'R', cache, ghApi });
  assert.equal(first.state, ACTIONS_STATES.DISABLED);
  assert.equal(second, first);
  assert.equal(calls, 2, 'the second probe is served from the cache');
});

// ---------------------------------------------------------------- YAML trigger matching

test('YAML: the three mango workflows would run for PR #520 (pull_request on main)', () => {
  const analysis = analyzeWorkflowFiles(mangoWorkflows, mangoPr);
  assert.equal(analysis.wouldTrigger, true);
  assert.deepEqual(analysis.workflows.map(workflow => [workflow.name, workflow.wouldTrigger, workflow.events]).sort(), [
    ['github-pages.yml', true, ['pull_request']],
    ['kb.yml', true, ['pull_request']],
    ['validate.yml', true, ['pull_request']],
  ]);
});

test('YAML: commented-out triggers are not triggers', () => {
  const parsed = parseWorkflowTriggers('on:\n  # pull_request:\n  #   branches: [main]\n  workflow_dispatch:\njobs: {}\n');
  assert.deepEqual(Object.keys(parsed.events), ['workflow_dispatch']);
  assert.equal(analyzeWorkflowFiles([{ name: 'w.yml', content: 'on:\n  # pull_request:\n  workflow_dispatch:\n' }], mangoPr).wouldTrigger, false);
});

test('YAML: string, list and map forms of on:', () => {
  assert.deepEqual(Object.keys(parseWorkflowTriggers('on: pull_request').events), ['pull_request']);
  assert.deepEqual(Object.keys(parseWorkflowTriggers('on: [push, workflow_dispatch]').events), ['push', 'workflow_dispatch']);
  assert.equal(parseWorkflowTriggers('on: [unclosed').ok, false);
  // A file the parser rejects counts as triggered: CI cannot be ruled out.
  assert.equal(analyzeWorkflowFiles([{ name: 'bad.yml', content: 'on: [unclosed' }], mangoPr).wouldTrigger, true);
});

test('YAML: branches / branches-ignore match the base branch of pull_request', () => {
  const pr = { ...mangoPr, baseRef: 'develop' };
  assert.equal(eventTriggersForPullRequest('pull_request', { branches: ['main'] }, pr).triggers, false);
  assert.equal(eventTriggersForPullRequest('pull_request', { branches: ['dev*'] }, pr).triggers, true);
  assert.equal(eventTriggersForPullRequest('pull_request', { 'branches-ignore': ['develop'] }, pr).triggers, false);
  assert.equal(eventTriggersForPullRequest('pull_request', { branches: ['releases/**'] }, { ...pr, baseRef: 'releases/v1/hotfix' }).triggers, true);
  assert.equal(eventTriggersForPullRequest('pull_request', { branches: ['releases/*'] }, { ...pr, baseRef: 'releases/v1/hotfix' }).triggers, false);
});

test('YAML: paths and paths-ignore match the changed files', () => {
  assert.equal(eventTriggersForPullRequest('pull_request', { paths: ['src/**'] }, mangoPr).triggers, false, 'no changed file under src/');
  assert.equal(eventTriggersForPullRequest('pull_request', { paths: ['docs/**'] }, mangoPr).triggers, true);
  assert.equal(eventTriggersForPullRequest('pull_request', { 'paths-ignore': ['**.md'] }, mangoPr).triggers, false, 'every changed file is markdown');
  assert.equal(eventTriggersForPullRequest('pull_request', { 'paths-ignore': ['docs/**'] }, mangoPr).triggers, true, 'CHANGELOG.md is not ignored');
  assert.equal(eventTriggersForPullRequest('pull_request', { paths: ['src/**'] }, { ...mangoPr, changedFiles: null }).triggers, true, 'unknown files: assumed to match');
  assert.equal(pathFiltersAllow(['a.md', 'src/x.js'], { paths: ['**', '!**.md'] }), true);
  assert.equal(pathFiltersAllow(['a.md'], { paths: ['**', '!**.md'] }), false);
});

test('YAML: types without opened/synchronize/reopened never run for a push to the PR', () => {
  assert.equal(eventTriggersForPullRequest('pull_request', { types: ['labeled'] }, mangoPr).triggers, false);
  assert.equal(eventTriggersForPullRequest('pull_request_target', { types: ['synchronize'] }, mangoPr).triggers, true);
});

test('YAML: non-PR events never run for a pull request', () => {
  for (const event of ['workflow_dispatch', 'schedule', 'repository_dispatch', 'workflow_run', 'workflow_call', 'merge_group', 'release']) {
    assert.equal(eventTriggersForPullRequest(event, {}, mangoPr).triggers, false, event);
  }
});

test('YAML: an unparseable workflow counts as triggered (fail safe), a valid one beside it is still judged', () => {
  const result = analyzeWorkflowFiles(
    [
      { name: 'broken.yml', content: 'on: [pull_request\njobs: {' },
      { name: 'dispatch.yml', content: 'on: workflow_dispatch\njobs: {}' },
    ],
    mangoPr
  );
  const [broken, dispatch] = result.workflows;
  assert.equal(broken.wouldTrigger, true);
  assert.match(broken.assumed[0], /could not be parsed/);
  assert.equal(dispatch.wouldTrigger, false);
  assert.equal(result.wouldTrigger, true);
});

test('YAML: push runs only for a same-repository PR, never for a fork; tags-only push never runs', () => {
  assert.equal(eventTriggersForPullRequest('push', {}, mangoPr).triggers, true);
  assert.equal(eventTriggersForPullRequest('push', { branches: ['main'] }, mangoPr).triggers, false, 'head branch is not main');
  assert.equal(eventTriggersForPullRequest('push', {}, { ...mangoPr, isFork: true }).triggers, false);
  assert.equal(eventTriggersForPullRequest('pull_request', {}, { ...mangoPr, isFork: true }).triggers, true, 'a fork PR still runs pull_request');
  assert.equal(eventTriggersForPullRequest('push', { tags: ['v*'] }, mangoPr).triggers, false);
});

test('filter patterns: GitHub cheat-sheet semantics', () => {
  assert.ok(filterPatternToRegExp('feature/*').test('feature/a'));
  assert.ok(!filterPatternToRegExp('feature/*').test('feature/a/b'));
  assert.ok(filterPatternToRegExp('**/migrate-*.sql').test('migrate-1.sql'));
  assert.ok(filterPatternToRegExp('*.jsx?').test('page.js'));
  assert.equal(refFiltersAllow('main', { include: ['main', '!main'] }), false, 'last matching pattern wins');
});

// ---------------------------------------------------------------- states

test('states: action_required as status and as conclusion is approval, never failure/unknown', () => {
  for (const item of [
    { status: 'action_required', conclusion: null },
    { status: 'completed', conclusion: 'action_required' },
  ]) {
    assert.equal(isApprovalRequired(item), true);
    assert.equal(classifyCheckState(item), CHECK_STATES.APPROVAL);
    assert.equal(summarizeCheckStates([item, { status: 'completed', conclusion: 'success' }]).status, 'approval_required');
  }
  // A genuine failure outranks an approval: the AI can fix it.
  assert.equal(
    summarizeCheckStates([
      { status: 'completed', conclusion: 'action_required' },
      { status: 'completed', conclusion: 'failure' },
    ]).status,
    'failure'
  );
});

test('states: startup_failure is a failure; queued/pending; cancelled; no checks', () => {
  assert.equal(classifyCheckState({ status: 'completed', conclusion: 'startup_failure' }), CHECK_STATES.FAILED);
  assert.equal(summarizeCheckStates([{ status: 'completed', conclusion: 'startup_failure' }]).status, 'failure');
  assert.equal(classifyCheckState({ status: 'queued', conclusion: null }), CHECK_STATES.QUEUED);
  assert.equal(summarizeCheckStates([{ status: 'completed', conclusion: 'cancelled' }]).status, 'cancelled');
  assert.equal(summarizeCheckStates([]).status, 'no_checks');
});

test('states: the mango queued workflow_dispatch runs are out-of-band, so the commit has no runs to wait for', () => {
  const summary = summarizeRunStates(mangoRuns);
  assert.equal(summary.status, 'no_runs');
  assert.equal(summary.outOfBandRuns.length, 3);
  assert.equal(summary.relevantRuns.length, 0);
  assert.equal(summarizeRunStates(mangoRuns, { includeOutOfBand: true }).status, 'pending');
});

// ---------------------------------------------------------------- decision

test('decision: Actions disabled + PR would trigger CI → not reachable; would not trigger → reachable', () => {
  const disabled = { state: ACTIONS_STATES.DISABLED };
  const triggers = analyzeWorkflowFiles(mangoWorkflows, mangoPr);
  const blocked = assessCiReachability({ actions: disabled, triggers });
  assert.equal(blocked.reachable, false);
  assert.equal(blocked.reason, CI_STOP_REASONS.ACTIONS_DISABLED);
  assert.equal(assessCiReachability({ actions: disabled, triggers: analyzeWorkflowFiles(mangoWorkflows, { ...mangoPr, baseRef: 'gh-pages' }) }).reachable, true, 'no workflow runs for gh-pages');
  assert.equal(assessCiReachability({ actions: disabled, triggers: null }).reachable, false, 'unknown triggers cannot rule CI out');
  assert.equal(assessCiReachability({ actions: { state: ACTIONS_STATES.UNKNOWN }, triggers }).reachable, true, 'unknown Actions state keeps the bounded waits');
});

test('decision: the message says manual action required, auto-merge blocked, enable Actions or merge manually', () => {
  const message = buildActionsDisabledMessage({ owner: 'o', repo: 'r', workflowNames: ['CI'] });
  assert.match(message, /GitHub Actions is disabled for o\/r/);
  assert.match(message, /Manual action required/);
  assert.match(message, /CI-verified mergeable state cannot be reached/);
  assert.match(message, /--auto-merge is blocked/);
  assert.match(message, /Enable GitHub Actions/);
  assert.match(message, /merge the pull request manually/);
  assert.equal(findTerminalCiBlocker([{ type: 'ci_pending' }, { type: 'ci_approval_required' }]).type, 'ci_approval_required');
  assert.equal(findTerminalCiBlocker([{ type: 'ci_failure' }]), null);
});

test('pull-request-ci: mango PR #520 with Actions disabled stops with actions_disabled', async () => {
  const result = await findTerminalCommitCiBlocker({
    owner: 'G-Ivan-A',
    repo: 'mango_ba_prompts',
    prNumber: 520,
    sha: mangoRuns[0].head_sha,
    runs: mangoRuns,
    deps: {
      probe: async () => ({ state: ACTIONS_STATES.DISABLED, source: 'actions-page-404', evidence: ['GET …/actions → 404'] }),
      getPullRequestTriggerContext: async () => ({ ...mangoPr, headSha: mangoRuns[0].head_sha }),
      checkWorkflowsHavePRTriggers: async () => ({ hasPRTriggers: true, workflows: mangoWorkflows.map(file => ({ name: file.name })) }),
    },
  });
  assert.equal(result.blocker?.type, CI_STOP_REASONS.ACTIONS_DISABLED);
  assert.equal(result.blocker.terminal, true);
  assert.equal(result.outOfBandRuns.length, 3);
  assert.equal(result.relevantRuns.length, 0);
  assert.ok(result.blocker.details.every(line => typeof line === 'string'));
});

test('pull-request-ci: no workflow would run → no blocker even though Actions is disabled', async () => {
  const result = await assessActionsForPullRequest({ owner: 'o', repo: 'r', prNumber: 1, deps: { probe: async () => ({ state: ACTIONS_STATES.DISABLED, evidence: [] }), getPullRequestTriggerContext: async () => ({ ...mangoPr, headSha: mangoRuns[0].head_sha }), checkWorkflowsHavePRTriggers: async () => ({ hasPRTriggers: false, workflows: [], skippedWorkflows: [] }) } });
  assert.equal(result.blocker, null);
});

test('pull-request-ci: a started PR run skips the probe; an approval run or check stops at once; out-of-band approvals are ignored', async () => {
  const noProbe = { probe: () => assert.fail('a started run proves Actions is enabled') };
  const started = await findTerminalCommitCiBlocker({ owner: 'o', repo: 'r', runs: [{ event: 'pull_request', status: 'in_progress' }], deps: noProbe });
  assert.equal(started.blocker, null);
  for (const run of [
    { name: 'CI', event: 'pull_request', status: 'action_required', conclusion: null },
    { name: 'CI', event: 'pull_request', status: 'completed', conclusion: 'action_required' },
  ]) {
    const result = await findTerminalCommitCiBlocker({ owner: 'o', repo: 'r', runs: [run], deps: noProbe });
    assert.equal(result.blocker?.type, CI_STOP_REASONS.APPROVAL_REQUIRED);
  }
  const check = await findTerminalCommitCiBlocker({ owner: 'o', repo: 'r', approvalChecks: [{ provider: 'github-actions', name: 'build', status: 'completed', conclusion: 'action_required' }], probeActions: false });
  assert.equal(check.blocker?.type, CI_STOP_REASONS.APPROVAL_REQUIRED);
  const outOfBand = await findTerminalCommitCiBlocker({ owner: 'o', repo: 'r', runs: [{ event: 'workflow_dispatch', status: 'completed', conclusion: 'action_required', checkSuiteId: 9 }], approvalChecks: [{ provider: 'github-actions', name: 'dispatch', conclusion: 'action_required', checkSuiteId: 9 }], probeActions: false });
  assert.equal(outOfBand.blocker, null);
});

test('index re-exports the module', () => {
  for (const name of ['probeActionsAvailability', 'analyzeWorkflowFiles', 'summarizeCheckStates', 'findTerminalCommitCiBlocker', 'CI_STOP_REASONS']) assert.equal(typeof ciState[name] === 'undefined', false, name);
});

// ---------------------------------------------------------------- stop reasons and Telegram

test('stop reasons: actions_disabled and ci_approval_required say manual action is required', () => {
  for (const reason of ['actions_disabled', 'ci_approval_required']) {
    assert.ok(Object.hasOwn(STOP_REASONS, reason));
    const description = describeStopReason(reason);
    assert.match(description.detail, /Manual action required/);
    assert.match(description.detail, /--auto-merge` is blocked/);
    assert.ok(description.nextSteps.some(step => /manually/.test(step)));
  }
  assert.match(describeStopReason('actions_disabled').nextSteps[0], /Enable GitHub Actions/);
});

test('Telegram: the last CI stop in the session log becomes a completion section', () => {
  const log = ['[2026-12-09T12:52:00Z] [INFO] 🔄 checking', `[2026-12-09T12:53:00Z] [INFO] ${formatAutomationStopLogLine('actions_disabled', describeStopReason('actions_disabled').title)}`, `[2026-12-09T12:53:00Z] [INFO] ${AUTOMATION_STOP_LOG_MESSAGE_PREFIX}${buildActionsDisabledMessage({ owner: 'G-Ivan-A', repo: 'mango_ba_prompts' })}`].join('\n');
  const parsed = parseCiStopFromLog(log);
  assert.equal(parsed.reason, 'actions_disabled');
  assert.match(parsed.message, /GitHub Actions is disabled for G-Ivan-A\/mango_ba_prompts/);
  const section = buildCiStopSectionFromLog(log);
  assert.match(section, /CI blocked/);
  assert.match(section, /Manual action required: GitHub Actions is disabled for the repository/);
  assert.match(section, /Enable GitHub Actions/);
  // Another stop after it decides how the run ended; non-CI stops never reach this section.
  assert.equal(parseCiStopFromLog(`${log}\n${formatAutomationStopLogLine('watch_timeout', 'the watch timeout was reached')}`), null);
  assert.equal(buildCiStopSectionFromLog('nothing here'), '');
});
