// @hive-mind-test-suite default
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanupStaleFixtures, listFixtureBranchDates } from '../src/lib/github/automation/fixtures/cleanup-task-fixtures.mjs';
import { matchingWorkflowRuns } from '../src/lib/github/automation/fixtures/e2e-workflow.mjs';
import { listRecords } from '../src/lib/github/automation/actions.mjs';

test('health checks distinguish an empty page from missing or malformed GitHub pages', () => {
  for (const invalid of [[], null, {}, [null], [[], {}], [[null]], [[1]], [[[]]]]) assert.throws(() => listRecords(invalid), /GitHub/);
  assert.deepEqual(listRecords([[]]), []);
  assert.deepEqual(listRecords([[{ number: 1 }], [{ number: 2 }]]), [{ number: 1 }, { number: 2 }]);
  assert.deepEqual(
    listRecords(
      [
        { total_count: 1, jobs: [] },
        { total_count: 1, jobs: [{ id: 2 }] },
      ],
      'jobs'
    ),
    [{ id: 2 }]
  );
  assert.throws(() => listRecords([{ message: 'unavailable' }], 'jobs'), /jobs/);
});

test('missing Actions pages cannot trigger a successful local fallback', () => {
  for (const invalid of [[], [{}]]) assert.throws(() => matchingWorkflowRuns(invalid, { sha: 'abc', workflows: [] }), /GitHub/);
});

test('partial GraphQL data cannot be mistaken for an empty fixture inventory', async () => {
  const pageInfo = { hasNextPage: false, endCursor: null };
  const page = (info, nodes = []) => ({ data: { repository: { refs: { nodes, pageInfo: info } } } });
  for (const response of [page(null), page({ hasNextPage: true, endCursor: null }), { ...page(pageInfo), errors: [{ message: 'partial' }] }, page(pageInfo, [{ name: 'e2e/integration/7/test', target: {} }])]) {
    await assert.rejects(listFixtureBranchDates('o/r', { graphql: async () => response }), /GraphQL/);
  }
  let calls = 0;
  const graphql = async () => page(++calls <= 2 ? { hasNextPage: true, endCursor: 'same' } : pageInfo);
  await assert.rejects(listFixtureBranchDates('o/r', { graphql }), /cursor/);
  assert.equal(calls, 2);
});

test('an absent REST timestamp never qualifies a fixture for deletion', async () => {
  const list = async () => [{ name: 'e2e/integration/7/test', commit: { sha: 'abc' } }];
  const api = async () => ({ commit: { committer: { date: null } } });
  await assert.rejects(cleanupStaleFixtures({ repository: 'o/r', list, api }), /timestamp/);
});

test('mandatory cleanup cannot report success without finishing the inventory', async () => {
  for (const dryRun of [false, true]) {
    const messages = [];
    const result = await cleanupStaleFixtures({ repository: 'o/r', list: async () => [], deadline: 0, log() {}, warn: message => messages.push(message), requireBranchDeletion: true, dryRun });
    assert.equal(result.incomplete, true);
    assert.equal(result.errors.length, dryRun ? 0 : 1);
    assert.match(messages[0], dryRun ? /^::warning/ : /^::error/);
  }
});

test('Actions listings cannot drop a page or count duplicate runs toward the total', () => {
  const page = (id, total = 2) => ({ workflow_runs: [{ id }], total_count: total });
  for (const pages of [[page(1)], [page(1), page(1)], [page(1), page(2, 1)], [page(1), { ...page(2), message: 'partial' }]]) {
    assert.throws(() => listRecords(pages, 'workflow_runs'), /GitHub/);
  }
  assert.deepEqual(listRecords([page(1), page(2)], 'workflow_runs'), [{ id: 1 }, { id: 2 }]);
});

test('overlapping fixture pages and malformed age limits never authorize removal', async () => {
  const node = { name: 'e2e/integration/run/test', target: { committedDate: '2000-01-01T00:00:00Z', oid: 'a'.repeat(40) } };
  await assert.rejects(listFixtureBranchDates('o/r', { graphql: async () => ({ data: { repository: { refs: { nodes: [node, node], pageInfo: { hasNextPage: false } } } } }) }), /duplicate/i);
  for (const maxAgeHours of [-1, NaN, Infinity]) await assert.rejects(cleanupStaleFixtures({ repository: 'o/r', list: async () => [], maxAgeHours, log() {} }), /age/i);
});
