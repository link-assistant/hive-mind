// @hive-mind-test-suite default,pr-essential
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reportAutoMergeBlockedByIssue } from '../src/lib/github/merge/auto-merge-attempt.mjs';
import { postMergedNotice, postReadyStatusComment, createReadyCommentState } from '../src/lib/github/merge/auto-merge-ready-comment.mjs';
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
