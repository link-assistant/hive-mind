/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as markers from '../src/lib/github/comments/tool-comments.mjs';
import { KILL_RECOVERY_NOTICE_MARKER } from '../src/lib/sessions/kill/recovery.mjs';
import { detectAndCountFeedback } from '../src/lib/github/solve/feedback.mjs';

test('each generated status marker is excluded from watch feedback, including prior kill notices', () => {
  for (const [name, value] of Object.entries({ ...markers, KILL_RECOVERY_NOTICE_MARKER })) {
    if (!name.endsWith('_MARKER')) continue;
    // A human can also use this heading. Only the paired footer proves authorship.
    const body = name === 'WORKING_SESSION_SUMMARY_MARKER' ? `## ${value}\n${markers.WORKING_SESSION_SUMMARY_AUTOMATED_FOOTER}` : value;
    assert.ok(markers.isToolGeneratedComment(body), name);
  }
  assert.equal(markers.isToolGeneratedComment('## Working session summary\nMy review'), false);
  assert.ok(markers.isToolGeneratedComment('  <!-- hive-mind:new-notice -->\nNew status'));
});

test('a static commit window counts each feedback revision once across five restart checks', async () => {
  const seenFeedback = new Set();
  const human = { id: 11, created_at: '2026-10-23T00:00:00Z', user: { login: 'reviewer' }, body: 'Please check again' };
  const old = { ...human, id: 12, body: '<!-- hive-mind:session-kill-notice -->\nPrior run' };
  const items = [old, human];
  const $ = async (parts, ...values) => {
    const cmd = String.raw({ raw: parts }, ...values);
    const result = cmd.startsWith('git log') ? '2026-10-20T22:35:56Z' : cmd.includes('api user') ? 'solver' : JSON.stringify(cmd.includes('issues/2/comments') ? items : cmd.includes('issues/1/comments') || cmd.includes('pulls/2/comments') ? [human] : []);
    return { code: 0, stdout: result, stderr: '' };
  };
  const check = async () => {
    const result = await detectAndCountFeedback({ seenFeedback, prNumber: 2, branchName: 'issue-1-test', owner: 'example', repo: 'repo', issueNumber: 1, isContinueMode: true, argv: {}, mergeStateStatus: 'CLEAN', prState: 'OPEN', workStartTime: null, log: async () => {}, formatAligned: () => '', cleanErrorMessage: String, $ });
    return [result.newPrComments, result.newPrReviewComments, result.newIssueComments];
  };
  assert.deepEqual(await check(), [1, 1, 1]);
  for (let i = 0; i < 5; i++) assert.deepEqual(await check(), [0, 0, 0]);
  items.push({ ...human, id: 13 });
  assert.deepEqual(await check(), [1, 0, 0]);
  items[2].updated_at = '2026-11-01T00:00:00Z';
  assert.deepEqual(await check(), [1, 0, 0]);
});
