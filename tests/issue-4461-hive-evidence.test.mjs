/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { batchCheckPullRequestsForIssues, batchCheckArchivedRepositories } from '../src/lib/github/batch.mjs';
import { recheckIssueConditions } from '../src/lib/github/hive/recheck.mjs';
import { parseIssueRef } from '../src/lib/github/hive/issue-relations.mjs';
import { currentHost } from '../src/lib/git-hosting/context.mjs';
const root = 'https://github.com/o/r';
const url = root + '/issues/3';
const issue = { number: 3, url, title: 'test', state: 'OPEN', parent: null, timelineItems: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] } };
const source = { __typename: 'PullRequest', number: 4, url: root + '/pull/4', title: 'solution', state: 'OPEN', headRefName: 'issue-3-abcdef123456', body: 'Fixes #3', isDraft: true };
const reply = value => ({ stdout: JSON.stringify(value) });
const payload = record => ({ data: { repository: { issue3: record } } });
const prEvent = { event: 'cross-referenced', source: { issue: { ...source, state: 'open', html_url: source.url, pull_request: { merged_at: null }, draft: true } } };
test('malformed issue names and decimal aliases cannot change the repository or item', () => {
  for (const bad of ['https://example.org/?next=' + url, url + 'abc', url + '000000000000000000', url.replace('/o/', '/../'), url.replace('/3', '/03')]) assert.equal(parseIssueRef(bad), null);
});
test('incomplete PR evidence falls back to all REST pages, including later drafts', async () => {
  for (const data of [payload({ ...issue, number: 5 }), payload({ ...issue, timelineItems: { ...issue.timelineItems, totalCount: 1 } }), payload({ ...issue, timelineItems: { ...issue.timelineItems, pageInfo: { hasNextPage: true } } }), { ...payload(issue), errors: [{}] }, payload({ ...issue, timelineItems: { ...issue.timelineItems, totalCount: 1, nodes: [{}] } })]) {
    const calls = [];
    const result = await batchCheckPullRequestsForIssues('o', 'r', [3], {
      run: async args => {
        calls.push(args);
        return reply(args[1] === 'graphql' ? data : [[], [prEvent, prEvent]]);
      },
    });
    assert.equal(result[3].openPRCount, 1);
    assert.equal(result[3].linkedPRs[0].isDraft, true);
    assert.deepEqual(calls[1], ['api', 'repos/o/r/issues/3/timeline', '--paginate', '--slurp']);
  }
});
test('complete GraphQL records count a draft once and retain ownership', async () => {
  const entry = { ...issue, timelineItems: { ...issue.timelineItems, nodes: [{ source }, { source }], totalCount: 2 } };
  const result = await batchCheckPullRequestsForIssues('o', 'r', [3], {
    run: async args => {
      assert.match(args.join(' '), /totalCount/);
      return reply(payload(entry));
    },
  });
  assert.equal(result[3].openPRCount, 1);
  assert.equal(result[3].linkedPRs[0].headRefName, source.headRefName);
});
test('denial, wrong archive identity and broken REST pages do not prove a free issue', async () => {
  for (const value of [[], [{}], [[{ event: 'cross-referenced' }]], [[{ event: 'cross-referenced', source: { issue: { ...prEvent.source.issue, number: 5 } } }]]]) {
    const result = await batchCheckPullRequestsForIssues('o', 'r', [3], { run: async () => reply(value) });
    assert.equal(result[3].openPRCount, null);
    assert.ok(result[3].error);
  }
  const archived = await batchCheckArchivedRepositories([{ owner: 'o', name: 'r' }], { run: async args => reply(args[1] === 'graphql' ? { data: { repo0: { nameWithOwner: 'o/x', isArchived: false } } } : { full_name: 'o/r', archived: 'false' }) });
  assert.equal(archived['o/r'], null);
});
test('each worker requires open issue, verified PR inventory and writable archive state on its host', async () => {
  const check = (target, overrides = {}) => recheckIssueConditions(target, { skipIssuesWithPrs: true }, { run: async () => reply({ ...issue, url: target }), pulls: async () => ({ 3: { openPRCount: 0, linkedPRs: [] } }), archives: async () => ({ 'o/r': false }), ...overrides });
  for (const changes of [
    { run: async () => reply({ ...issue, number: 4 }) },
    {
      run: async () => {
        throw Error('denied');
      },
    },
    { pulls: async () => ({ 3: { openPRCount: 0, linkedPRs: [], error: 'timeout' } }) },
    { archives: async () => ({}) },
  ])
    assert.equal((await check(url, changes)).defer, true);
  assert.equal((await check(url)).shouldProcess, true);
  assert.equal((await check('https://gitlab.com/o/r/-/issues/3', { archives: async () => ({ 'o/r': currentHost().name !== 'gitlab' }) })).shouldProcess, true);
  assert.equal((await check(url, { archives: async () => ({ 'o/r': true }) })).shouldProcess, false);
});

test('partial relations are reported as unavailable even when the server includes data', async () => {
  const { createIssueRelationsFetcher } = await import('../src/lib/github/hive/issue-relations.mjs');
  const empty = { nodes: [], totalCount: 0 };
  const row = { url, state: 'OPEN', blockedBy: empty, blocking: empty, subIssues: empty, parent: null };
  for (const node of [
    { ...row, blockedBy: { nodes: [], totalCount: 1 } },
    { ...row, url: root + '/issues/5' },
    { ...row, blocking: { nodes: [null], totalCount: 1 } },
  ]) {
    const warnings = [];
    const relations = await createIssueRelationsFetcher({ execGraphQL: async () => reply({ data: { r0: { i0: node } } }), log: async msg => warnings.push(msg) })([url]);
    assert.equal(relations.size, 0);
    assert.match(warnings.join(' '), /unavailable/);
  }
});
