// @hive-mind-test-suite default,pr-essential
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCIConsensus, getPRCommitShas, getAllActiveRepoRuns, waitForAllRepoActions } from '../src/lib/github/merge/repo-actions.mjs';
const sha = 'a'.repeat(40);
const old = 'b'.repeat(40);
const api = value => async () => ({ stdout: JSON.stringify(value) });
const params = { owner: 'fixture', repo: 'case', prNumber: 17, sha, getDetailedCIStatus: async () => ({ status: 'success', sha }), getCommitShas: async () => [old, sha], getWorkflowRunsForSha: async () => [] };

test('missing head or contradictory CI evidence never confirms readiness', async () => {
  for (const overrides of [{ sha: null }, { sha: undefined }, { errors: ['denied'] }, { errors: {} }, { hasApproval: true }, { hasQueued: true }, { hasPending: true }]) {
    const result = await checkCIConsensus({ ...params, getDetailedCIStatus: async () => ({ status: 'success', sha, ...overrides }) });
    assert.equal(result.allAgree, false, JSON.stringify(overrides));
  }
});
test('reject incomplete histories and request strict reads for every revision', async () => {
  for (const list of [[], [old], [sha, sha]]) {
    const result = await checkCIConsensus({ ...params, getCommitShas: async () => list });
    assert.equal(result.allAgree, false);
    assert.match(result.reasons.join(' '), /commit history/i);
  }
  const requested = [];
  const result = await checkCIConsensus({
    ...params,
    getWorkflowRunsForSha: async (_o, _r, ref, _v, options) => {
      assert.equal(options.throwOnError, true);
      requested.push(ref);
      return [];
    },
  });
  assert.equal(result.allAgree, true);
  assert.deepEqual(requested, [sha, old, sha]);
});

test('compare the pinned PR range across all pages and reject partial results', async () => {
  const base = 'c'.repeat(40);
  const meta = { base: { sha: base }, head: { sha }, commits: 2 };
  const page = { base_commit: { sha: base }, total_commits: 2, commits: [{ sha: old }] };
  const last = { ...page, commits: [{ sha }] };
  const read = pages =>
    getPRCommitShas('fixture', 'case', 17, false, async args => {
      if (args[1] === 'repos/fixture/case/pulls/17') return api(meta)();
      assert.deepEqual(args, ['api', `repos/fixture/case/compare/${base}...${sha}?per_page=100`, '--paginate', '--slurp']);
      return api(pages)();
    });
  assert.deepEqual(await read([page, last]), [old, sha]);
  for (const pages of [[], [page], [last, page], [last, last], [page, { ...last, errors: ['denied'] }], [page, { ...last, total_commits: 3 }], [page, { ...last, base_commit: { sha: old } }]]) await assert.rejects(read(pages));
});

test('routed PR histories require valid ordered revisions on both other providers', async () => {
  const { withTarget } = await import('../src/lib/git-hosting/context.mjs');
  for (const provider of ['gitlab', 'bitbucket'])
    await withTarget({ provider }, async () => {
      const read = pages =>
        getPRCommitShas('fixture', 'case', 17, false, async args => {
          assert.deepEqual(args, ['api', 'repos/fixture/case/pulls/17/commits', '--paginate', '--slurp']);
          return api(pages)();
        });
      assert.deepEqual(await read([[{ sha: old }], [{ sha }]]), [old, sha]);
      for (const pages of [[], [[]], [[{}]], [[{ sha }, { sha }]]]) await assert.rejects(read(pages));
    });
});

test('incomplete repository reads cannot clear a wait and permanent denials stop polling', async () => {
  const clear = { total_count: 0, workflow_runs: [] };
  for (const pages of [[], [{}], [{ ...clear, total_count: 1 }], [{ ...clear, errors: ['denied'] }]]) await assert.rejects(getAllActiveRepoRuns('fixture', 'case', false, api(pages)));
  let calls = 0;
  const result = await waitForAllRepoActions('fixture', 'case', {
    run: async () => {
      calls++;
      throw new Error('HTTP 403 secret');
    },
    pollInterval: 1,
    timeout: 500,
  });
  assert.equal(result.success, false);
  assert.equal(result.failure.code, 'permission');
  assert.equal(calls, 1);
  let cancelled = false;
  const late = await waitForAllRepoActions('fixture', 'case', {
    run: api([clear]),
    onStatusUpdate: () => {
      cancelled = true;
    },
    isCancelled: () => cancelled,
  });
  assert.equal(late.cancelled, true);
  assert.equal(late.success, false);
});

test('cancellation during the first repository read stops the remaining status probes', async () => {
  let calls = 0;
  const result = await waitForAllRepoActions('fixture', 'case', {
    run: async () => {
      calls++;
      return api([{ total_count: 0, workflow_runs: [] }])();
    },
    isCancelled: () => calls > 0,
  });
  assert.equal(result.cancelled, true);
  assert.equal(calls, 1);
});
