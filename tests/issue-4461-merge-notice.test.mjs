// @hive-mind-test-suite default,pr-essential
import { refreshMergedNotice } from '../src/lib/github/merge/reconcile-notice.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reportAutoMergeBlockedByIssue } from '../src/lib/github/merge/auto-merge-attempt.mjs';
import { readinessAfterChecks, postMergedNotice, postReadyStatusComment, createReadyCommentState } from '../src/lib/github/merge/auto-merge-ready-comment.mjs';
import { postTrackedComment } from '../src/lib/github/comments/tool-comments.mjs';

const stale = readFileSync(new URL('./fixtures/issue-4461/notice-85.txt', import.meta.url), 'utf8').trim();
const log = '\n\n## 🤖 Solution Draft Log\nKeep this log.';
const target = { owner: 'example', repo: 'r', prNumber: 85, issueNumber: 84 };
function fixture({ author = 'solver', fail = false, changed = false } = {}) {
  const row = { id: 717, user: { login: author }, body: stale + log, created_at: '2026-12-30T17:45:00Z', issue_url: 'https://api.github.com/repos/example/r/issues/85' };
  const writes = [];
  const $ =
    options =>
    async (strings, ...values) => {
      const command = String.raw(strings, ...values);
      const json = value => ({ code: 0, stdout: JSON.stringify(value) });
      if (command === 'gh api user --jq .login') return { code: 0, stdout: 'solver' };
      if (command === 'gh api repos/example/r/issues/85/comments --paginate --slurp') return json([[], [row]]);
      if (command === 'gh api repos/example/r/issues/comments/717') return json(changed ? { ...row, body: 'Human edit' } : row);
      if (command.includes(' -X ')) {
        writes.push(command);
        if (fail) return { code: 1, stderr: 'unconfirmed' };
        row.body = JSON.parse(options.stdin).body;
        return json(row);
      }
      return { code: 1, stderr: 'unrecognized command' };
    };
  return { row, writes, $ };
}
const report = api => reportAutoMergeBlockedByIssue({ ...target, commandRunner: api.$, mergeBlockers: [{ reason: 'merge_prerequisite', message: '1 declared merge prerequisite is unmet.', details: ['Dependency #12 is open.'] }] });
test('reconcile the deployed notice, then update the same comment when the PR merges', async () => {
  const api = fixture();
  const result = await report(api);
  assert.equal(result.posted, true);
  assert.deepEqual(api.writes, ['gh api repos/example/r/issues/comments/717 -X PATCH --input -']);
  assert.ok(api.row.body.endsWith(log));
  assert.match(api.row.body, /Dependency #12 is open/);
  assert.doesNotMatch(api.row.body, /reopen|manually|docs\.githu/i);
  assert.equal((await report(api)).skipped, 'duplicate');
  assert.equal(api.writes.length, 1);
  assert.equal(await postMergedNotice(postTrackedComment, { $: api.$, owner: 'example', repo: 'r', targetNumber: 85, body: '## 🎉 Auto-merged' }), true);
  assert.equal(api.row.body, '## 🎉 Auto-merged' + log);
  assert.equal(api.writes.length, 2);
  assert.equal(api.writes[1], api.writes[0]);
});
test('a ready review replaces the stale blocker and keeps the log', async () => {
  const api = fixture();
  const state = createReadyCommentState();
  const result = await postReadyStatusComment({ ...target, $: api.$, state, ciLine: '- All CI checks have passed', checkForExistingComment: async () => false, postTrackedComment });
  assert.equal(result, 'ready');
  assert.equal(api.writes.length, 1);
  assert.match(api.writes[0], /PATCH/);
  assert.match(api.row.body, /Ready to merge/);
  assert.ok(api.row.body.endsWith(log));
});
test('never overwrite another author, race a changed notice or retry an uncertain update as a new send', async () => {
  for (const args of [{ author: 'reader' }, { changed: true }, { fail: true }]) {
    const api = fixture(args);
    if (args.author) {
      const result = await postMergedNotice(postTrackedComment, { $: api.$, owner: 'example', repo: 'r', targetNumber: 85, body: '## 🎉 Auto-merged' });
      assert.equal(result, true);
      assert.equal(api.writes.length, 1);
      assert.match(api.writes[0], /POST/);
    } else {
      const result = await report(api);
      assert.ok(result.error);
      assert.equal(api.writes.length, args.fail ? 1 : 0);
      assert.ok(api.writes.every(c => c.includes('PATCH')));
    }
  }
});

test('holds with no detail rows still change the rendered status', async () => {
  const api = fixture();
  const state = createReadyCommentState();
  const reportHold = message => postReadyStatusComment({ ...target, $: api.$, state, holds: [{ title: 'Dependencies', reason: 'merge_prerequisite_unverified', message, items: [] }], ciLine: '- Checks passed', postTrackedComment });
  assert.equal(await reportHold('Unknown state'), 'blocked');
  assert.equal(await reportHold('Permission denied'), 'blocked');
  assert.match(api.row.body, /Permission denied/);
  assert.equal(api.writes.length, 2);
});

test('a merge discovered after restart updates a prior hold without attributing the merge to automation', async () => {
  const api = fixture();
  const options = { ...target, $: api.$, targetNumber: 85 };
  const pr = { state: 'closed', merged: true, number: 85, head: { sha: 'a'.repeat(40) } };
  for (const wrong of [{ number: 84 }, { state: 'open' }, { merged: false }, { head: null }]) await refreshMergedNotice(postTrackedComment, options, { ...pr, ...wrong });
  assert.equal(api.writes.length, 0);
  await refreshMergedNotice(postTrackedComment, options, pr);
  await refreshMergedNotice(postTrackedComment, options, pr);
  assert.equal(api.writes.length, 1);
  assert.match(api.row.body, /Pull request merged/);
  assert.doesNotMatch(api.row.body, /Auto-merged|manual|reopen/i);
});

test('head drift, stale target, malformed issue and provider errors suppress readiness advice', () => {
  const params = { ...target, checkedHeadSha: 'a'.repeat(40), holds: [] };
  const pr = { number: 85, state: 'open', head: { sha: params.checkedHeadSha } };
  const issue = { number: 84, state: 'open' };
  const check = (pr, issue) => readinessAfterChecks({ data: { pr, issue }, mergeBlockers: [] }, params);
  assert.equal(check({ ...pr, head: { sha: 'b'.repeat(40) } }, issue).action, 'refresh');
  for (const wrong of [{ number: 84 }, { errors: ['unavailable'] }, { state: 'closed' }, { draft: true }]) assert.equal(check({ ...pr, ...wrong }, issue).action, 'stop');
  for (const wrong of [{ number: 85 }, { errors: ['unavailable'] }, { state: 'missing' }]) check(pr, { ...issue, ...wrong });
  assert.deepEqual(
    params.holds.map(h => h.reason),
    Array(3).fill('issue_unverified')
  );
});

test('the next decision replaces a preflight stop instead of leaving stale instructions', async () => {
  const api = fixture();
  const { buildManualMergeNotice } = await import('../src/lib/github/merge/auto-merge-preflight.mjs');
  api.row.body = buildManualMergeNotice('permission is unknown.') + log;
  assert.equal((await report(api)).posted, true);
  assert.deepEqual(api.writes, ['gh api repos/example/r/issues/comments/717 -X PATCH --input -']);
  assert.match(api.row.body, /Dependency #12 is open/);
  assert.ok(api.row.body.endsWith(log));
});

import { pendingDelivery } from '../src/lib/github/merge/reconcile-notice.mjs';
import { readDelivery, reconcileDelivery } from '../src/lib/github/merge/delivery-status.mjs';

test('reconcile a later push failure by merge SHA after restart, without losing the log or conflating closure and delivery', async () => {
  const api = fixture();
  api.row.body = '## 🎉 Auto-merged\n\nPR checks passed.' + pendingDelivery + log;
  const record = { ...target, number: 85, sha: 'b'.repeat(40), branch: 'main', closure: 'closed' };
  const workflow = { id: 52913145287, path: '.github/workflows/release.yml', repository: { full_name: 'example/r' }, head_sha: record.sha, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'failure', run_attempt: 1 };
  const job = { id: 123, run_id: workflow.id, run_attempt: 1, head_sha: record.sha, name: 'Release', status: 'completed', conclusion: 'skipped' };
  let pages = [{ total_count: 0, workflow_runs: [] }];
  const jobs = [job];
  const run = async args => {
    assert.deepEqual(args.slice(2), ['--paginate', '--slurp']);
    if (args[1].endsWith('/jobs?per_page=100')) return { stdout: JSON.stringify([{ total_count: jobs.length, jobs }]) };
    assert.equal(args[1], 'repos/example/r/actions/runs?event=push&head_sha=' + record.sha + '&branch=main&per_page=100');
    return { stdout: JSON.stringify(pages) };
  };
  assert.ok((await reconcileDelivery(record, run, api.$)).ok);
  assert.match(api.row.body, /Post-merge CI pending/);
  const restarted = JSON.parse(JSON.stringify(record));
  pages = [{ total_count: 1, workflow_runs: [workflow] }];
  assert.ok((await reconcileDelivery(restarted, run, api.$)).ok);
  assert.match(api.row.body, /Linked issues closed/);
  assert.match(api.row.body, /Post-merge CI failed/);
  assert.match(api.row.body, /example\/r\/actions\/runs\/52913145287/);
  assert.match(api.row.body, /Release skipped/);
  for (const key of ['Requirements', 'Publication', 'Deployment']) assert.ok(api.row.body.includes(key + ' unverified'));
  assert.ok(api.row.body.endsWith(log));
  assert.equal((await reconcileDelivery(restarted, run, api.$)).skipped, 'duplicate');
  assert.equal(api.writes.length, 2);
  for (const [conclusion, expected] of [
    ['cancelled', 'cancelled'],
    ['success', 'passed'],
    ['skipped', 'skipped'],
    [null, 'unverified'],
  ]) {
    workflow.conclusion = conclusion;
    assert.equal((await readDelivery(record, run)).ci, expected);
  }
  workflow.conclusion = 'cancelled';
  jobs.push({ ...job, id: 124, name: 'Pipeline Status', conclusion: 'failure' });
  assert.equal((await readDelivery(record, run)).ci, 'failed');
  for (const change of [{ head_sha: 'a'.repeat(40) }, { head_branch: 'other' }, { event: 'pull_request' }, { repository: {} }]) {
    pages[0].workflow_runs = [{ ...workflow, ...change }];
    assert.equal((await reconcileDelivery(restarted, run, api.$)).ok, false);
  }
  pages[0].total_count = 2;
  pages[0].workflow_runs = [workflow];
  await assert.rejects(readDelivery(record, run), /Incomplete/);
  assert.equal(api.writes.length, 2);
});

test('only a published tag and complete provider deployment receipts for the merge commit establish delivery', async () => {
  const { readReceipts } = await import('../src/lib/github/merge/delivery-status.mjs');
  const record = { owner: 'example', repo: 'r', sha: 'a'.repeat(40) };
  const release = { databaseId: 123, publishedAt: '2026-12-30T11:01:00Z', isDraft: false, tagCommit: { oid: record.sha } };
  const node = { databaseId: 456, commit: { oid: record.sha }, latestStatus: { state: 'SUCCESS' } };
  const deployments = { pageInfo: { hasNextPage: false }, totalCount: 1, nodes: [node] };
  const repository = { nameWithOwner: 'example/r', latestRelease: release, object: { oid: record.sha, deployments } };
  const read = () =>
    readReceipts(record, async args => {
      assert.ok(args.includes('sha=' + record.sha));
      return { stdout: JSON.stringify([{ data: { repository } }]) };
    });
  assert.deepEqual(await read(), { publication: 123, deployments: [{ id: 456, state: 'delivered' }] });
  release.tagCommit.oid = 'b'.repeat(40);
  node.latestStatus.state = 'FAILURE';
  assert.deepEqual(await read(), { publication: null, deployments: [{ id: 456, state: 'failed' }] });
  deployments.totalCount = 2;
  await assert.rejects(read(), /Incomplete/);
  deployments.nodes.push(node);
  await assert.rejects(read(), /Incomplete/);
  deployments.nodes[1] = { ...node, databaseId: 789, commit: { oid: release.tagCommit.oid } };
  await assert.rejects(read(), /Incomplete/);
});

test('a successful optional push cannot stand in for the required release workflow and Pipeline Status on the same merge', async () => {
  const api = fixture();
  api.row.body = '## 🎉 Auto-merged\n\nPull request checks passed.' + pendingDelivery + log;
  const record = { ...target, number: 85, sha: 'b'.repeat(40), branch: 'main', closure: 'closed', requirePipeline: true };
  const docs = { id: 41, path: '.github/workflows/docs.yml', repository: { full_name: 'example/r' }, head_sha: record.sha, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success', run_attempt: 1 };
  const release = { ...docs, id: 42, path: '.github/workflows/release.yml' };
  const status = { id: 4, run_id: 42, run_attempt: 1, head_sha: record.sha, name: 'Pipeline Status', status: 'completed', conclusion: 'success' };
  const runs = [docs],
    jobs = [];
  const run = async args => ({ stdout: JSON.stringify([args[1].includes('/jobs?') ? { total_count: jobs.length, jobs } : { total_count: runs.length, workflow_runs: runs }]) });
  assert.equal((await readDelivery({ ...record, requirePipeline: false }, run)).ci, 'passed');
  assert.equal((await readDelivery({ ...record, owner: 'link-assistant', repo: 'hive-mind', requirePipeline: undefined }, async () => ({ stdout: JSON.stringify([{ total_count: 1, workflow_runs: [{ ...docs, repository: { full_name: 'link-assistant/hive-mind' } }] }]) }))).ci, 'pending');
  const check = async expected => {
    assert.ok((await reconcileDelivery(record, run, api.$)).ok);
    assert.equal(record.ci, expected);
    assert.equal(record.commentId, 717);
    assert.match(api.row.body, new RegExp('Post-merge CI ' + expected));
    assert.ok(api.row.body.endsWith(log));
  };
  await check('pending');
  runs.push(release);
  await check('unverified');
  jobs.push({ ...status, name: 'Renamed' });
  await check('unverified');
  jobs.push({ ...status, id: 5, conclusion: 'skipped' });
  await check('unverified');
  jobs[1].conclusion = 'failure';
  await check('failed');
  release.run_attempt = 2;
  release.status = 'in_progress';
  jobs.splice(0);
  await check('pending');
  release.status = 'completed';
  jobs.push({ ...status, run_attempt: 2 }, { ...status, id: 6, name: 'Release', conclusion: 'skipped', run_attempt: 2 });
  await check('passed');
  assert.equal(record.releases[0].state, 'skipped');
  jobs.push({ ...status, id: 7, run_attempt: 2 });
  await check('unverified');
  docs.conclusion = 'failure';
  await check('failed');
});

test('C# template 155 discusses a prerequisite annotation without declaring a merge dependency', async () => {
  const { findMergePrerequisiteDeclarations: find } = await import('../src/lib/github/merge/merge-prerequisites.mjs');
  const context = { owner: 'link-foundation', repo: 'csharp-ai-driven-development-pipeline-template' };
  const body = '* #152. Combine an unacquired runner with a failed test, or omit the test from a partial page. [Failed-job retries](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs) replay unrelated failures. Require complete distinct IDs, classify the attempt and recheck live and latest runs before one mutation. Only a matching failed aggregate step and prerequisite annotation excuse a failed gate. runner-acquisition tests cover mixed outcomes, pagination, stale attempts, gate evidence and pure capacity loss.';
  assert.deepEqual(find(body, context), []);
  assert.equal(find(body + '\nDepends on #12', context).length, 1);
});
