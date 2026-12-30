/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { tryFetchIssuesWithGraphQL } from '../src/lib/github/graphql.mjs';
import { getFailedWorkflowRuns, getRetriggerableWorkflowRuns } from '../src/lib/github/ci/cancelled-ci-rerun.mjs';
import { classifyPreExistingCiFailures } from '../src/lib/github/ci/ci-pre-existing-failure.mjs';

const page = (nodes, totalCount = nodes.length, more = false) => ({ nodes, totalCount, pageInfo: { hasNextPage: more, endCursor: more ? 'next' : null } });
const repo = { name: 'project', owner: { login: 'owner' }, isArchived: false, issues: { totalCount: 2 } };
const issue = number => ({ number, url: `https://github.com/owner/project/issues/${number}` });
const repos = { data: { organization: { repositories: page([repo]) } } };
const issues = (...args) => ({ data: { repository: { issues: page(...args) } } });
async function discover(...responses) {
  let calls = 0;
  const request = async () => {
    calls++;
    if (!responses.length) throw new Error('denied');
    return responses.shift();
  };
  const result = await tryFetchIssuesWithGraphQL(
    'owner',
    'organization',
    async () => {},
    error => error.message,
    100,
    100,
    { request, sleep: async () => {} }
  );
  return { ...result, calls };
}

test('GitHub discovery rejects partial GraphQL inventories, errors and repeated cursors before fallback', async () => {
  const partial = issues([issue(1)], 2, true);
  for (const response of [{ ...repos, errors: [{ message: 'denied' }] }, issues([issue(1)], 2), issues([issue(1), issue(1)]), { ...issues([issue(1), issue(2)]), errors: [{ message: 'denied' }] }, undefined]) {
    const result = await discover(repos, partial, response);
    assert.equal(result.success, false);
    assert.deepEqual(result.issues, []);
  }
  assert.equal((await discover(repos, partial, issues([issue(2)], 3, true))).calls, 3);
  assert.equal((await discover({ ...repos, errors: [{}] })).success, false);
  const complete = await discover(repos, partial, issues([issue(2)], 2));
  assert.equal(complete.success, true);
  assert.deepEqual(
    complete.issues.map(i => i.number),
    [1, 2]
  );
});

test('timeouts are failures and missing baseline evidence never proves an existing failure', () => {
  const timed = { status: 'completed', conclusion: 'timed_out' };
  assert.deepEqual(getFailedWorkflowRuns([timed]), [timed]);
  assert.deepEqual(getRetriggerableWorkflowRuns([timed]), []);
  assert.deepEqual(classifyPreExistingCiFailures({ failingChecks: [{ name: 'build' }], references: [] }).preExisting, []);
});
