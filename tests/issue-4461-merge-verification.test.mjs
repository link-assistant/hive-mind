/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkBranchCIHealth, waitForCommitCI } from '../src/lib/github/merge/ci.mjs';
import { evaluateBranchCIHealth } from '../src/lib/github/ci/branch-ci-health.mjs';
import { ensureTargetBranchReady } from '../src/lib/telegram/merge/branch-gate.mjs';
import * as provider from '../src/ci-state/lib/provider.mjs';
const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const run = { id: 1, name: 'check', status: 'completed', event: 'push', head_sha: sha, conclusion: 'success' };
const options = { findTerminalBlocker: async () => ({}), pollInterval: 1 };
test('post-merge CI requires a terminal result for the requested revision', async () => {
  for (const changes of [{ conclusion: 'stale' }, { conclusion: 'new-status' }, { head_sha: other }, { status: 'queued' }]) {
    const result = await waitForCommitCI('o', 'r', sha, { ...options, getRuns: async () => [{ ...run, ...changes }] });
    assert.equal(result.success, false);
    assert.match(result.error, /verif/i);
  }
  assert.equal((await waitForCommitCI('o', 'r', sha, { ...options, getRuns: async () => [run] })).status, 'success');
});
test('cancellation during a read cannot publish a passing post-merge check', async () => {
  let cancelled = false;
  const result = await waitForCommitCI('o', 'r', sha, {
    ...options,
    isCancelled: () => cancelled,
    getRuns: async () => {
      cancelled = true;
      return [run];
    },
  });
  assert.equal(result.status, 'cancelled');
});
test('unknown branch head or stale run cannot open the target branch gate', async () => {
  for (const commits of [[], [{ sha }]]) {
    const health = await evaluateBranchCIHealth({ branch: 'main', commits, getRuns: async () => [{ ...run, conclusion: 'stale' }] });
    assert.equal(health.healthy, false);
    assert.equal(health.unverified, true);
  }
});
test('unavailable default branch must never fall back to a different branch', async () => {
  const result = await ensureTargetBranchReady(
    {
      getDefaultBranch: async () => {
        throw new Error('private-canary');
      },
      log: () => {},
      checkBranchCIHealth: async () => ({ healthy: true }),
    },
    { checkHealth: true, waitForActiveRuns: false }
  );
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.error, /private-canary/);
});
test('workflow pages must be complete and match their head or requested branch', () => {
  const page = { total_count: 1, workflow_runs: [run] };
  for (const bad of [[], [{ ...page, errors: ['denied'] }], [{ ...page, total_count: 2 }], [{ ...page, workflow_runs: [{ ...run, head_sha: other }] }], [{ ...page, total_count: 2, workflow_runs: [run, run] }]]) assert.throws(() => provider.workflowRunsForRef(bad, { sha }), /inventory|identity/i);
  assert.deepEqual(provider.workflowRunsForRef([page], { sha }), [run]);
  assert.throws(() => provider.workflowRunsForRef([page], { branch: 'main' }), /identity/);
});

test('checkBranchCIHealth requires the same branch tip after reading runs and distinguishes absence from access loss', async () => {
  const head = sha => ({ stdout: JSON.stringify([{ sha }]) });
  for (const read of [
    async () => ({ stdout: '[]' }),
    async () => {
      throw new Error('denied');
    },
    (() => {
      let n = 0;
      return async () => head(n++ ? other : sha);
    })(),
  ]) {
    const result = await checkBranchCIHealth('o', 'r', 'main', { read, getRuns: async () => [run] });
    assert.equal(result.healthy, false);
    assert.equal(result.unverified, true);
  }
  const verify = getRuns => checkBranchCIHealth('o', 'r', 'main', { read: async () => head(sha), getRuns });
  assert.equal(
    (
      await verify(async () => {
        throw new Error('denied');
      })
    ).unverified,
    true
  );
  assert.equal((await verify(async () => [])).verified, false);
  assert.equal((await verify(async () => [run])).verified, true);
});

test('permanent read denial does not enter the no-runs grace period and temporary failure can recover', async () => {
  const probe = async code => {
    let polls = 0;
    const result = await waitForCommitCI('o', 'r', sha, {
      ...options,
      getRuns: async (...args) => {
        assert.equal(args[4].throwOnError, true);
        if (++polls === 1) throw Object.assign(new Error(code), { code });
        return [run];
      },
    });
    return { polls, status: result.status };
  };
  assert.deepEqual(await probe('EACCES'), { polls: 1, status: 'unverified' });
  assert.deepEqual(await probe('ECONNRESET'), { polls: 2, status: 'success' });
});

import { MergeQueueProcessor, MergeItemStatus } from '../src/lib/telegram/merge/queue.mjs';

function queueFor(ci, options = {}) {
  const writes = [];
  const processor = new MergeQueueProcessor({
    owner: 'o',
    repo: 'r',
    checkPRMergeable: async () => ({ mergeable: true }),
    checkPRCIStatus: async () => ci,
    mergePullRequest: async (o, r, n, options) => {
      writes.push(options);
      return { success: true };
    },
    getMergeCommitSha: async () => ({ sha: other }),
    ...options,
  });
  processor.sleep = async () => {};
  const item = { pr: { number: 3 }, getDescription: () => 'test' };
  return { processor, writes, item };
}

test('an unverified or cancelled queue check never reaches the merge write', async () => {
  for (const ci of [{ status: 'unknown' }, { status: 'success' }, { status: 'success', sha, allPassed: false }, { status: 'nonsense', sha }, { status: 'success', sha, allPassed: true }]) {
    const { processor, writes, item } = queueFor(ci);
    if (ci.sha && ci.status === 'success' && ci.allPassed !== false)
      processor.checkPRCIStatus = async () => {
        processor.isCancelled = true;
        return ci;
      };
    await processor.processItem(item);
    assert.equal(writes.length, 0);
    assert.notEqual(item.status, MergeItemStatus.MERGED);
  }
});
test('both immediate and delayed checks pin the merge to the checked commit', async () => {
  for (const ci of [
    { status: 'success', sha, allPassed: true },
    { status: 'pending', sha: other },
  ]) {
    const { processor, writes, item } = queueFor(ci, { waitForCI: async () => ({ success: true, status: 'success', sha, allPassed: true }) });
    await processor.processItem(item);
    assert.equal(writes[0].checkedHeadSha, sha);
    assert.equal(item.status, MergeItemStatus.MERGED);
  }
});
test('absent merge commit is an unverified post-merge check', async () => {
  const { processor, item } = queueFor({});
  const result = await processor.waitForPostMergeCI(item);
  assert.equal(result.success, false);
  assert.match(result.error, /commit/i);
});
test('uncertain merge receipt stops the queue before any following PR', async () => {
  const requests = [];
  const { processor, item } = queueFor(
    { status: 'success', sha, allPassed: true },
    {
      mergePullRequest: async (_owner, _repo, number) => {
        requests.push(number);
        return { success: false, unverified: true, error: 'Merge not confirmed' };
      },
    }
  );
  processor.ensureTargetBranchReady = async () => ({ ok: true });
  processor.items = [item, { ...item, pr: { number: 4 } }];
  const result = await processor.runForTarget();
  assert.deepEqual(requests, [3]);
  assert.equal(result.success, false);
  assert.match(result.error, /not confirmed/);
});

import { postMergedNotice } from '../src/lib/github/merge/auto-merge-ready-comment.mjs';
test('a lost status comment warns once without retrying or exposing private text', async () => {
  const warnings = [];
  const post = fn => postMergedNotice(fn, { targetNumber: 3 }, message => warnings.push(message));
  let attempts = 0;
  assert.equal(
    await post(async () => {
      attempts++;
      throw new Error('private-canary');
    }),
    false
  );
  assert.equal(attempts, 1);
  assert.equal(await post(async () => ({ ok: false })), false);
  assert.equal(await post(async () => ({ ok: true })), true);
  assert.equal(warnings.length, 2);
  assert.doesNotMatch(warnings.join(' '), /private-canary/);
});
