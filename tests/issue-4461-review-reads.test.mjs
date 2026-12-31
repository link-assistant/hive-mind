/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchReviewThreads } from '../src/lib/github/reviews/review-threads.mjs';
import { fetchReviewBotActivity } from '../src/lib/github/reviews/review-bots.mjs';
import { checkForNonBotComments } from '../src/lib/github/merge/auto-merge-helpers.mjs';
import { reviewActivity } from '../src/lib/git-hosting/reviews.mjs';
import * as gate from '../src/lib/github/merge/auto-merge-review-gate.mjs';

const target = { owner: 'a', repo: 'b', prNumber: 1 };
const response = data => ({ code: 0, stdout: JSON.stringify(data) });
const graph = (pullRequest, extra) => response({ data: { repository: { pullRequest } }, ...extra });
const empty = { nodes: [] };
const page = { ...empty, pageInfo: { hasNextPage: false } };
const partial = { errors: [{ message: 'private' }] };
const createdAt = '2026-12-28T12:00:00Z';
const pr = { headRefOid: 'abc', comments: empty, reviews: empty, timelineItems: empty, commits: { nodes: [{ commit: { oid: 'abc', committedDate: createdAt } }] } };

test('review threads reject partial data, absent pagination, invalid nodes and exhausted cursors', async () => {
  for (const [reviewThreads, extra] of [[page, partial], [empty], [{ ...page, nodes: [null] }], [{ ...page, pageInfo: { hasNextPage: true } }], [{ ...page, pageInfo: { hasNextPage: true, endCursor: 'more' } }]]) {
    const result = await fetchReviewThreads({ ...target, maxPages: 1, commandRunner: async () => graph({ reviewThreads }, extra) });
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.error, /private/);
  }
  assert.equal((await fetchReviewThreads({ ...target, commandRunner: async () => graph({ reviewThreads: page }) })).ok, true);
});

test('a bot read must establish the head and complete activity, including reactions', async () => {
  for (const [first, second] of [
    [graph(pr, partial), response([])],
    [graph({ ...pr, comments: null }), response([])],
    [graph({ ...pr, headRefOid: 'other' }), response([])],
    [graph(pr), response({ message: 'no' })],
    [graph(pr), { code: 1, stderr: 'private' }],
  ]) {
    const replies = [first, second];
    const result = await fetchReviewBotActivity({ ...target, commandRunner: async () => replies.shift() });
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.error, /private/);
  }
});

test('a failed review source does not discard independent human feedback or certify absence', async () => {
  const comment = { id: 3, created_at: createdAt, user: { login: 'alice' }, body: 'feedback' };
  for (const failure of [response({}), response([null]), { code: 1, stderr: 'private' }, new Error('private'), { code: 0, stdout: '[' }]) {
    const answers = [{ code: 0, stdout: 'bot' }, response([comment]), failure, response([]), response([])];
    const result = await checkForNonBotComments('a', 'b', 1, 2, new Date(0), false, async () => {
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    });
    assert.deepEqual(
      result.comments.map(row => row.id),
      [3]
    );
    assert.equal(result.incomplete, true);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test('the merge watcher requires complete evidence from each enabled check', () => {
  const valid = { ok: true };
  for (const state of [
    [{ incomplete: true }, valid, valid],
    [{}, valid, { ok: false }],
    [{}, { ok: false }, valid],
  ])
    assert.equal(gate.reviewReadsComplete(...state), false);
  assert.equal(gate.reviewReadsComplete({}, valid, valid), true);
});

test('GitLab and Bitbucket commit failures and unavailable GitLab awards are unknown', async () => {
  const fail = async () => {
    throw new Error('unavailable');
  };
  const service = { path: () => '', route: () => '', getPullRequest: async () => ({ ...pr, headRepositoryOwner: { login: 'a' }, headRepository: { name: 'b' } }), comments: async () => [] };
  for (const gl of [true, false]) await assert.rejects(reviewActivity({ ...service, gl, client: { request: fail, list: async () => [] } }, target));
  await assert.rejects(reviewActivity({ ...service, gl: true, client: { request: async () => ({ date: createdAt }), list: fail } }, target));
});

test('provider approval snapshots have no GitHub review ID or submission time', async () => {
  const { withTarget } = await import('../src/lib/git-hosting/context.mjs');
  for (const provider of ['gitlab', 'bitbucket']) {
    const approvals = [{ state: 'APPROVED', user: { login: 'author' } }];
    if (provider === 'bitbucket') approvals.push({ state: 'CHANGES_REQUESTED', user: { login: 'alice', uuid: 'user-1' }, submitted_at: createdAt });
    const answers = [{ code: 0, stdout: 'bot' }, response([]), response([]), response(approvals)];
    const result = await withTarget({ provider }, () => checkForNonBotComments('a', 'b', 1, null, new Date(0), false, async () => answers.shift()));
    assert.ok(!result.incomplete);
    assert.equal(result.hasNewComments, provider === 'bitbucket');
  }
});

test('feedback polling recovers after incomplete data without changing its time boundary', async () => {
  const read = rows => {
    const answers = [{ code: 0, stdout: 'bot' }, response(rows), response([]), response([])];
    return checkForNonBotComments('a', 'b', 1, null, new Date(0), false, async () => answers.shift());
  };
  const failed = await read([{}]);
  const recovered = await read([{ id: 1, created_at: createdAt, user: { login: 'alice' }, body: 'feedback' }]);
  const valid = { ok: true };
  assert.equal(gate.reviewReadsComplete(failed, valid, valid), false);
  assert.equal(gate.reviewReadsComplete(recovered, valid, valid), true);
  assert.equal(recovered.hasNewComments, true);
});
