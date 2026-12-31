/** @hive-mind-test-suite default */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkIdentity, codacyFeedback } from '../src/ci-state/lib/provider.mjs';
import { summarizeCheckStates } from '../src/ci-state/lib/states.mjs';
import { findTerminalCommitCiBlocker } from '../src/ci-state/lib/pull-request-ci.mjs';
import { prepareCiCdIssue } from '../src/lib/cli/fix/ci-cd-issue.mjs';
import { diagnoseFailure } from '../src/lib/runtime/errors/diagnosis.mjs';

test('Memory check needs remediation, only a current Actions check asks for approval', async () => {
  const check = { type: 'check_run', conclusion: 'action_required', status: 'completed', ...checkIdentity({ app: { slug: 'codacy-production' }, output: { title: 'one issue' } }, 'head') };
  const approval = { ...check, provider: 'github-actions' };
  assert.deepEqual(summarizeCheckStates([check, approval]).failedChecks, [check]);
  assert.equal(summarizeCheckStates([{ ...check, provider: null }]).status, 'unknown');
  const probe = approvalChecks => findTerminalCommitCiBlocker({ approvalChecks, sha: 'head', probeActions: false });
  assert.equal((await probe([check, { ...approval, sha: 'old' }])).blocker, null);
  assert.equal((await probe([check, approval])).blocker.runs.length, 1);
  assert.deepEqual(codacyFeedback({ owner: 'linksplatform', repo: 'Memory', prNumber: 223, annotations: ['MC0001', 'private.py:20'] }), ['Read the [Codacy findings for this PR](https://app.codacy.com/api/v3/analysis/organizations/gh/linksplatform/repositories/Memory/pull-requests/223/issues).']);
});

for (const failure of ['HTTP 403', 'offline', 'truncated', 'empty'])
  test('Actions history ' + failure, async () => {
    const run = async (_, args) => {
      const endpoint = args[1];
      if (endpoint.includes('/actions/')) {
        if (failure === 'empty') return { code: 0, stdout: '[{"workflows":[]}]' };
        if (failure === 'truncated') return { code: 0, stdout: '[{"total_count":3,"workflow_runs":[]}]' };
        return { code: 1, stderr: failure };
      }
      return { code: 0, stdout: endpoint === 'repos/o/r' ? 'main' : '{"sha":"abc"}' };
    };
    const draft = await prepareCiCdIssue({ repository: { fullName: 'o/r' }, run, warn: () => {} });
    if (failure === 'empty') assert.match(draft.body, /runs found:\*\* 0/);
    else {
      assert.match(draft.body, /Actions history is (unavailable|incomplete)/);
      assert.doesNotMatch(draft.body, /runs found:\*\* 0/);
    }
  });
test('primary cause survives cleanup failure', () => {
  const report = diagnoseFailure('read', new Error('unexpected', { cause: { code: 'EACCES', stderr: 'permission denied' } }), { secondary: [new Error('remove failed')] });
  assert.match(report.message, /unexpected.*EACCES permission denied/);
  assert.match(report.secondary[0].message, /remove failed/);
});

test('stderr and request identity survive truncation while public messages withhold operator details', () => {
  const nested = { code: 'EACCES', stderr: 'cannot read /home/anonymous/settings for person@example.org, chat_id=-123456' };
  const err = { message: 'x'.repeat(900), stderr: 'unknown provider response', exitCode: 9, signal: 'SIGTERM', response: { headers: { 'x-github-request-id': 'A:1' }, data: { message: 'provider refused' } }, cause: nested };
  nested.cause = err;
  const report = diagnoseFailure('Queue dispatch', err, { attempt: 2, secondary: [{}] });
  assert.match(report.message, /unknown provider response.*provider refused.*truncated.*exit 9.*request A:1/);
  assert.match(report.publicMessage, /Queue dispatch failed on attempt 2. Permission denied.*unknown.*log at/);
  assert.doesNotMatch(report.publicMessage, /provider|settings/);
  assert.doesNotMatch(JSON.stringify(report), /anonymous|person@example|123456/);
  assert.equal(report.chainTruncated, true);
  assert.match(report.secondary[0].message, /No error text available/);
});

for (const resume of [null, 'previous-session']) {
  test('final tool feedback is retrieval-only on Codacy ' + (resume ? 'auto-resume' : 'auto-restart'), async () => {
    const { iterationFeedback } = await import('../src/lib/github/solve/restart-shared.mjs');
    const params = { owner: 'linksplatform', repo: 'Memory', prNumber: 223, codacy: true, argv: { resume }, feedbackLines: ['MC0001 private.py:20', 'MC0002 replace this line', 'diagnostic output'], annotations: [] };
    assert.deepEqual(iterationFeedback(params), ['Read the [Codacy findings for this PR](https://app.codacy.com/api/v3/analysis/organizations/gh/linksplatform/repositories/Memory/pull-requests/223/issues).']);
    assert.deepEqual(iterationFeedback({ ...params, repo: null }), ['Open the Codacy check details on the current pull request and read the current findings.']);
    assert.match(iterationFeedback({ ...params, argv: { resume, outsideFork: true } }).at(-1), /outside contributor/);
  });
}

import { getPullRequestChangeStats } from '../src/lib/github/pulls/pull-request-changes.mjs';
test('an interrupted diff is neither a measured change nor an empty pull request and records the fallback', async () => {
  const short = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1,2 @@\n-old\n+new\n';
  const calls = [];
  const probe = fallback =>
    getPullRequestChangeStats({
      owner: 'example',
      repo: 'demo',
      prNumber: 2,
      $: () => async strings => {
        calls.push(strings[0]);
        return strings[0].startsWith('gh pr diff') ? { code: 0, stdout: short } : fallback;
      },
    });
  const unavailable = await probe({ code: 1, stderr: 'HTTP 403 Request not permitted' });
  assert.equal(unavailable.measured, false);
  assert.equal(unavailable.diffState, 'partial');
  assert.match(unavailable.diagnosis.secondary[0].message, /HTTP 403/);
  const recovered = await probe({ code: 0, stdout: short + '+line\n' });
  assert.equal(recovered.measured, true);
  assert.equal(recovered.additions, 2);
  assert.equal(recovered.diffState, 'recovered');
  assert.equal(calls.length, 4);
});

test('rejected labels record the missing metadata but uncertain creation never authorizes a duplicate', async () => {
  const { createTaskIssue } = await import('../src/lib/github/task/issue-creation.mjs');
  const setup = (error, replies) => {
    let count = 0;
    const create = () =>
      createTaskIssue({
        repository: { fullName: 'owner/repo' },
        title: 'T',
        body: 'B',
        labels: ['dependencies'],
        run: async (_, args) => {
          if (args[0] === 'api') return replies;
          count++;
          return count === 1 ? { code: 1, stderr: error } : { code: 0, stdout: 'https://github.com/owner/repo/issues/42' };
        },
      });
    return { create, count: () => count };
  };
  const unavailable = { code: 1, stderr: 'read unavailable' };
  const missing = setup("could not add label: 'dependencies' not found", unavailable);
  assert.deepEqual((await missing.create()).omittedMetadata, ['labels']);
  for (const replies of [unavailable, { code: 0, stdout: '{}' }, { code: 0, stdout: '[]' }]) {
    const denied = setup('HTTP 403: Permission denied', replies);
    await assert.rejects(denied.create(), /Permission denied/);
    assert.equal(denied.count(), 1);
  }
  const partial = setup('issue type "Bug" not found', unavailable);
  await assert.rejects(partial.create(), /lookup unavailable/);
  assert.equal(partial.count(), 1);
});

import * as provider from '../src/ci-state/lib/provider.mjs';
import { reconcileStaleCIBlockers } from '../src/lib/github/merge/auto-merge-helpers.mjs';

test('CLEAN cannot discard external, unidentified or current failures', () => {
  const blockers = [{ type: 'ci_failure' }];
  const clean = { mergeable: true, mergeableState: 'MERGEABLE', mergeStateStatus: 'CLEAN', headSha: 'abc' };
  for (const check of [{ type: 'status', conclusion: 'failure' }, { type: 'status', conclusion: 'error' }, { provider: 'github-actions', conclusion: 'failure' }, {}]) assert.deepEqual(reconcileStaleCIBlockers(blockers, { status: 'failure', sha: 'abc', checks: [check] }, clean), blockers);
});
test('reject duplicate, unidentified and wrong-head inventories, preserve a second-page failure', () => {
  const check = { id: 1, name: 'Build', head_sha: 'abc', app: { slug: 'github-actions' }, status: 'completed', conclusion: 'success' };
  for (const checks of [[check, check], [{}], [{ ...check, app: null }], [{ ...check, head_sha: 'old' }]]) assert.throws(() => provider.checksForHead([{ check_runs: checks, total_count: checks.length }], 'abc'));
  const pages = ['success', 'error'].map((state, i) => ({ sha: 'abc', total_count: 2, statuses: [{ state, context: 'CI' + i, id: i + 1 }] }));
  assert.equal(summarizeCheckStates(provider.statusesForHead(pages, 'abc')).status, 'failure');
  for (const invalid of [[pages[0]], [pages[0], pages[0]], [{ ...pages[0], sha: 'old' }, pages[1]]]) assert.throws(() => provider.statusesForHead(invalid, 'abc'));
});
test('missing workflow state, branch or duplicate IDs cannot certify zero runs', async () => {
  for (const workflows of [
    [{ id: 1 }],
    [{ id: 1, state: 'active' }],
    [
      { id: 1, state: 'disabled_manually' },
      { id: 1, state: 'disabled_manually' },
    ],
  ]) {
    const run = async (_, args) => ({ code: 0, stdout: args[1] === 'repos/o/r' ? 'main' : JSON.stringify(args[1].includes('workflows?') ? [{ workflows }] : args[1].includes('/1/runs') ? { workflow_runs: [{ id: 10, workflow_id: 1 }] } : args[1].includes('actions/runs') ? [{ workflow_runs: [] }] : { sha: 'abc' }) });
    const draft = await prepareCiCdIssue({ repository: { fullName: 'o/r' }, run });
    assert.notEqual(draft.coverage.state, 'complete');
    assert.doesNotMatch(draft.body, /runs found:\*\* 0/);
  }
});

test('a changed head invalidates both CI inventories before returning', async () => {
  const { readPullRequestChecks } = await import('../src/lib/github/merge/merge.mjs');
  let head = 'aaaaaaa';
  let count = 0;
  const result = await readPullRequestChecks('team', 'repo', 1, async command => {
    if (command.startsWith('gh pr')) return { stdout: JSON.stringify({ headRefOid: head }) };
    assert.match(command, /--paginate --slurp/);
    if (command.includes('check-runs')) return { stdout: '[{"total_count":0,"check_runs":[]}]' };
    const pages = ['success', 'failure'].map((state, i) => ({ sha: head, total_count: 2, statuses: [{ id: i + 1, context: 'status' + i, state }] }));
    head = 'bbbbbbb';
    count++;
    return { stdout: JSON.stringify(pages) };
  });
  assert.equal(count, 2);
  assert.equal(result.sha, head);
  assert.equal(summarizeCheckStates(result.allChecks).status, 'failure');
});

import { api } from '../src/lib/git-hosting/api.mjs';
import { getProvider } from '../src/lib/git-hosting/index.mjs';
test('API-only adapter preserves total and SHA before combining status pages', async () => {
  const p = getProvider('github', { apiOnly: true });
  const path = 'repos/o/r/commits/abcdef0/status';
  const rows = Array.from({ length: 101 }, (_, n) => ({ id: n + 1, context: 'check-' + n, state: n === 100 ? 'failure' : 'success' }));
  const response = (statuses, total = 101) => ({ sha: 'abcdef0', statuses, total_count: total });
  p.client.request = async url => response(new URL(url).searchParams.has('page') ? rows.slice(100) : rows.slice(0, 100));
  const page = await api(p, path, { paginate: true });
  assert.equal(page.statuses.at(-1).state, 'failure');
  for (const value of [response(rows.slice(0, 2)), { ...response([], 0), sha: 'old' }]) {
    p.client.request = async () => value;
    await assert.rejects(api(p, path, { paginate: true }), /inventory/);
  }
});

test('approval checks require Actions and the evaluated head, even if a status context mimics the app', async () => {
  for (const check of [{ type: 'status', provider: 'github-actions', sha: 'head' }, { provider: 'github-actions' }, { sha: 'head' }]) {
    const result = await findTerminalCommitCiBlocker({ sha: 'head', probeActions: false, approvalChecks: [{ ...check, conclusion: 'action_required' }] });
    assert.equal(result.blocker, null);
  }
});

import { isExternalReviewLimitCheck } from '../src/lib/github/reviews/external-review-limit.mjs';
import { checkWorkflowApprovalStatus } from '../src/lib/github/repositories/contributing-guidelines.mjs';

test('a failing job quoting a CodeRabbit credit message remains actionable', () => {
  const description = 'CodeRabbit review limit reached';
  assert.equal(isExternalReviewLimitCheck({ name: 'lint', description }), false);
  assert.equal(isExternalReviewLimitCheck({ provider: 'github-actions', name: 'CodeRabbit', description }), false);
  assert.equal(isExternalReviewLimitCheck({ provider: 'coderabbitai', name: 'Review', description }), true);
});

test('approval checks reject missing and stale head evidence', async () => {
  const sha = 'a'.repeat(40);
  for (const [head, list] of [
    ['oops', []],
    [sha, null],
    [sha, [{ head_sha: 'b'.repeat(40), status: 'action_required', name: 'CI' }]],
  ]) {
    const status = await checkWorkflowApprovalStatus('o', 'r', { sha: head, listRuns: async () => list });
    assert.ok(status.error);
    assert.equal(status.hasApprovalRequired, false);
  }
});

test('a signaled zero exit cannot certify an empty diff, and blank and signed lines count inside hunks', async () => {
  const probe = reply => getPullRequestChangeStats({ owner: 'o', repo: 'r', prNumber: 1, $: () => async () => ({ code: 0, ...reply }) });
  assert.equal((await probe({ signal: 'SIGTERM', stdout: '' })).measured, false);
  const result = await probe({ stdout: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n-\n---value\n+\n+++value\n' });
  assert.deepEqual([result.additions, result.deletions], [2, 2]);
});
