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
