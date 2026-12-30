// @hive-mind-test-suite default,pr-essential
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { findMergePrerequisiteDeclarations } from '../src/lib/github/merge/merge-prerequisites.mjs';
import { createReviewGate, resolveReviewGateOptions } from '../src/lib/github/merge/auto-merge-review-gate.mjs';
import { checkIssueCompletionBeforeMerge, fetchRequirementsSnapshot } from '../src/lib/github/issues/completion.mjs';
import { createRequirementsReportTemplate, formatRequirementsReport, extractExplicitRequirements } from '../src/lib/github/issues/issue-requirements.mjs';
import { buildAutoMergeBlockedComment } from '../src/lib/automation/automation-stop-reporting.mjs';

const summary = readFileSync(new URL('./fixtures/issue-4461/registry-295.txt', import.meta.url), 'utf8');
const target = { owner: 'link-foundation', repo: 'package-registry-manager', prNumber: 295, issueNumber: 294 };
const slug = target.owner + '/' + target.repo;
const sha = '318bd016a686f805862ea48156f52f87f64866ba';
const numbers = [294, 287, 288, 290];
const links = numbers.map(n => 'Fixes #' + n).join('\n') + '\n\n44 checks passed, 9 skipped.';
const trusted = 'Verify a real trusted run, exact published revisions and a clean consumer install.';
const criteria = ['Account for the child issues.', 'Check the audit outcome.', trusted, 'Check the package configuration.'];

test('registry 295 summary does not make open children prerequisites in any default mode', async () => {
  const declarations = text => findMergePrerequisiteDeclarations(text, { ...target, selfNumbers: [295, 294] }).flatMap(d => d.references.map(r => r.number));
  for (const text of [summary, summary.replace('documents the prerequisites', 'documents the requirements'), summary + '\nDo not merge.']) assert.deepEqual(declarations(text), []);
  assert.deepEqual(declarations(summary + '\nDepends on #12'), [12]);
  for (const mode of ['autoMerge', 'autoRestartUntilMergeable', 'autoInputUntilMergeable']) {
    const reads = [];
    const commandRunner = async (strings, ...values) => {
      const command = String.raw(strings, ...values);
      reads.push(command);
      return { code: 0, stdout: JSON.stringify(command.endsWith('/pulls/295') ? { body: links } : [[], [{ body: summary }]]) };
    };
    const gate = createReviewGate({ ...target, commandRunner, options: resolveReviewGateOptions({ [mode]: true }) });
    assert.deepEqual(await gate.collectHolds({ alreadyReported: [] }), []);
    assert.equal(reads.length, 2);
  }
});

// Reconstruct the incident before merge with only the three cited children.
// Evidence below is simulated, never an assertion about the actual deployment.
function incident() {
  const pr = { number: 295, body: links, head: { sha, ref: 'issue-294-example' }, base: { ref: 'main' }, created_at: '2021-01-01T00:00:00Z', html_url: 'https://github.com/' + slug + '/pull/295' };
  const issues = numbers.map((number, i) => ({ number, title: 'Task ' + number, state: 'open', created_at: '2020-01-01T00:00:00Z', body: (number === 288 ? '- ' : '- [ ] ') + criteria[i], html_url: 'https://github.com/' + slug + '/issues/' + number }));
  const nodes = numbers.map(number => ({ number, repository: { nameWithOwner: slug } }));
  const responses = new Map([
    ['', { default_branch: 'main' }],
    ['/pulls/295', pr],
    ['/issues/295/comments', [[{ id: 8233006308, body: summary }]]],
    ['/pulls/295/reviews', [[]]],
    ['/pulls/295/comments', [[]]],
    ['graphql', [{ data: { repository: { pullRequest: { closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes } } } } }]],
  ]);
  for (const issue of issues) {
    const base = '/issues/' + issue.number;
    responses.set(base, issue);
    responses.set(base + '/sub_issues', issue.number === 294 ? [issues.slice(1)] : [[]]);
    responses.set(base + '/comments', [[]]);
  }
  const run = async ([cmd, path]) => {
    assert.equal(cmd, 'api');
    const data = responses.get(path.replace('repos/' + slug, ''));
    assert.ok(data, path);
    return data instanceof Error ? Promise.reject(data) : { code: 0, stdout: JSON.stringify(data) };
  };
  const check = (requirementsReport = true) => checkIssueCompletionBeforeMerge({ ...target, run, requirementsReport });
  const publish = async (status, evidence) => {
    const snapshot = await fetchRequirementsSnapshot({ ...target, run });
    assert.equal(snapshot.linkBlocker, null);
    const value = createRequirementsReportTemplate(snapshot);
    for (const issue of value.issues) for (const item of issue.requirements) Object.assign(item, issue.number === 288 ? { status, evidence } : { status: 'done', evidence: 'Fixture check ' + issue.number + ' passed.' });
    pr.body = links + '\n\n' + formatRequirementsReport(value);
  };
  return { responses, check, publish };
}

test('inventory includes verification directives outside headings, excluding examples and quotes', () => {
  assert.deepEqual(extractExplicitRequirements('- ' + trusted + '\n> - Verify a quote.\n~~~\n- Verify a sample.\n~~~'), [trusted]);
});

test('registry 295 names the unverified work without inferring the same live criterion for siblings', async () => {
  const { check, publish } = incident();
  assert.equal((await check(false)).blocker, null);
  assert.match((await check()).blocker.details.join(' '), /#288: .*Verify a real trusted run/);
  await publish('blocked', '**Missing authorized JFrog access**. No live upload or licensed scan.');
  const { blocker } = await check();
  assert.equal(blocker.reason, 'incomplete_issue_requirements');
  assert.equal(blocker.retryable, false);
  const notice = buildAutoMergeBlockedComment({ blockers: [blocker], issueNumber: 294 });
  assert.match(notice, /#288: blocked requirement: Verify a real trusted run.*Missing authorized JFrog access/);
  assert.doesNotMatch(notice, /#287|#290|reopen|manually|merge_prerequisite|\*\*Missing/i);
  await publish('done', 'Trusted run 42 deployed revision abcd. Clean consumer installed abcd.');
  assert.equal((await check()).blocker, null);
});
test('bare status and closing claims do not satisfy a verification directive', async () => {
  const { check, publish } = incident();
  for (const evidence of ['CI passed', 'Fixes #288', 'No live upload', 'pending']) {
    await publish('done', evidence);
    assert.match((await check()).blocker?.details.join(' ') || '', /#288: .*Verify a real trusted run/, evidence);
  }
});
test('missing feedback pages, invalid records and denial cannot certify completion or expose stderr', async () => {
  const { responses, check, publish } = incident();
  await publish('done', 'Fixture trusted deployment and consumer installed revision abcd.');
  for (const response of [[], [[null]], [[{ id: 4 }]], [[{ id: 5, body: 'first' }], [{ id: 5, body: 'second' }]], [[{ body: 'unattributed' }]], new Error('HTTP 403 secret-canary')]) {
    responses.set('/pulls/295/comments', response);
    const { blocker } = await check();
    assert.equal(blocker?.reason, 'issue_completion_verification_failed');
    assert.doesNotMatch(JSON.stringify(blocker), /secret-canary/);
  }
});
