/**
 * @hive-mind-test-suite default
 * @see https://github.com/link-assistant/hive-mind/issues/1895
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listIssueBranchPullRequests, listOpenIssuePullRequests, selectIssueBranch } from '../src/solve.issue-branch.lib.mjs';

const repository = 'link-foundation/meta-language';
const nonDefaultBasePr = { number: 65, state: 'open', repository, branch: 'issue-49-3a3011bb1089', base: 'stacked-feature' };

function fakeGh(handle) {
  return function dollar(strings, ...values) {
    return Array.isArray(strings) ? handle(String.raw({ raw: strings }, ...values)) : dollar;
  };
}

test('finds a draft by its head regardless of the base branch or closing references', async () => {
  const $ = fakeGh(command => {
    assert.match(command, /pulls\?state=open&per_page=100 --paginate/);
    assert.match(command, /\^issue-49\(-\|\$\)/);
    assert.doesNotMatch(command, /linked:issue|--base/);
    return { code: 0, stdout: JSON.stringify(nonDefaultBasePr) };
  });
  const openPullRequests = await listOpenIssuePullRequests({ $, repository, issueNumber: 49 });
  const result = await selectIssueBranch({ issueNumber: 49, headRepository: repository, openPullRequests, getHistory: () => assert.fail('Open PR already found') });
  assert.deepEqual(result, { branch: nonDefaultBasePr.branch, pullRequest: nonDefaultBasePr });
});

test('exact history checks page through closed PRs and distinguish same-name fork heads', async () => {
  const own = { ...nonDefaultBasePr, state: 'closed' };
  const renamedFork = { ...own, number: 68, repository: 'link-foundation/another-repo' };
  const $ = fakeGh(command => {
    assert.match(command, /state=all.*head=link-foundation%3Aissue-49-3a3011bb1089 --paginate/);
    return { code: 0, stdout: [renamedFork, own].map(row => JSON.stringify(row)).join('\n') };
  });
  assert.deepEqual(await listIssueBranchPullRequests({ $, repository, headRepository: repository, branch: own.branch }), [own]);
});

test('aborts selection when a fresh GitHub read fails', async () => {
  const $ = fakeGh(() => ({ code: 1, stdout: '', stderr: 'HTTP 503' }));
  await assert.rejects(listOpenIssuePullRequests({ $, repository, issueNumber: 49 }), /HTTP 503/);
});
