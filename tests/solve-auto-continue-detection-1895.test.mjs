/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import test from 'node:test';
import { guardIssueCreation, openPullsForIssue } from '../src/lib/github/pulls/open-for-issue.mjs';
import { matchesIssuePattern } from '../src/lib/github/issue-branch.mjs';

const options = rows => ({
  owner: 'linksplatform',
  repo: 'Memory',
  issueNumber: 217,
  $: () => strings => {
    assert.match(strings.join(''), /--state open/);
    return { code: 0, stdout: JSON.stringify(rows) };
  },
});
const draft = { number: 218, isDraft: true, state: 'OPEN', headRefName: 'issue-217-64e87c9b9d00', body: 'Fixes #217' };
test('repeat fix reuses draft #218 even for a non-default base and ignores unrelated search results', async () => {
  const unrelated = { ...draft, number: 95, headRefName: 'issue-94-x', body: 'Closes other/repo#217' };
  const config = options([unrelated, draft, draft]);
  assert.deepEqual(await openPullsForIssue(config), [draft]);
  await assert.rejects(guardIssueCreation(config), /Continue PR #218/);
  await guardIssueCreation(options(['MERGED', 'CLOSED'].map(state => ({ ...draft, state }))));
});
test('all supported heads and closing keywords on arbitrary heads, sorted deterministically', async () => {
  const heads = ['ISSUE-217', 'issue-217-code', 'issue-217-01234567', draft.headRefName, 'feature/other'];
  const rows = heads.map((headRefName, number) => ({ ...draft, number: number + 1, headRefName, body: number === 4 ? 'Resolves linksplatform/Memory#217' : '' }));
  assert.deepEqual(await openPullsForIssue(options([...rows].reverse())), rows);
  assert.equal(matchesIssuePattern('issue-223-test', 22), false);
  assert.equal(matchesIssuePattern('issue-22', 223), false);
  assert.equal(matchesIssuePattern('issue-9007199254740993-a', '9007199254740993'), false);
  assert.equal(matchesIssuePattern('issue-217-a\u0000b', 217), false);
});
test('failed or malformed discovery never permits creation', async () => {
  await assert.rejects(guardIssueCreation(options([{ ...draft, body: undefined, headRefName: 'custom' }])), /Incomplete PR lookup/);
  await assert.rejects(guardIssueCreation(options([{ ...draft, headRefName: undefined }])), /Incomplete PR lookup/);
  for (const result of [{ code: 1 }, { code: 0, stdout: 'no json' }]) await assert.rejects(guardIssueCreation({ ...options([]), $: () => () => result }));
});
