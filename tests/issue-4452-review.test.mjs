// @hive-mind-test-suite default,pr-essential
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareCiCdIssue } from '../src/lib/cli/fix/ci-cd-issue.mjs';
import { fetchClosingIssueReferences } from '../src/lib/github/issues/issue-link-verification.mjs';
import { lookupPullRequestIssue } from '../src/lib/github/issues/pull-request-issue-url.mjs';
import { createAntigravityUsageTracker } from '../src/lib/agents/antigravity/pricing.mjs';
import { findMergePrerequisiteDeclarations } from '../src/lib/github/merge/merge-prerequisites.mjs';
import { createWorkerCheckpoint } from '../src/lib/cli/tasks/worker-checkpoint.mjs';
import { formatWorker, workerEvidence } from '../src/lib/sessions/worker-progress.mjs';

test('acceptance holds remain visible when CI passes, independent of links', () => {
  for (const text of ['**Acceptance remains incomplete.** See #20', '**Goal status: blocked.**', 'Production acceptance and the universal network guarantee remain open.', 'Please leave this PR unmerged.']) {
    const holds = findMergePrerequisiteDeclarations(text);
    assert.equal(holds.length, 1, text);
    assert.deepEqual(holds[0].references, []);
  }
  assert.deepEqual(findMergePrerequisiteDeclarations('Acceptance passed. The old tests were incomplete.'), []);
});

test('commit history requires requested SHA and distinguishes other branches', async () => {
  const sha = 'a'.repeat(40);
  for (const [head_sha, head_branch, expected] of [
    ['b'.repeat(40), 'main', 'incomplete'],
    [undefined, 'main', 'incomplete'],
    [sha, 'other', 'complete'],
    [sha, 'main', 'complete'],
  ]) {
    const run = async (_, [, path]) => {
      const value = path.includes('/actions/workflows?') ? [{ workflows: [{ id: 1, state: 'active' }] }] : path.includes('/actions/workflows/1/') ? { workflow_runs: [] } : path.includes('head_sha=') ? [{ workflow_runs: [{ workflow_id: 1, id: 2, head_branch, head_sha, status: 'completed', conclusion: 'success' }] }] : { sha };
      return { code: 0, stdout: path === 'repos/o/r' ? 'main' : JSON.stringify(value) };
    };
    const draft = await prepareCiCdIssue({ repository: { fullName: 'o/r' }, run, warn: assert.fail });
    assert.equal(draft.coverage.commit, expected);
    assert.equal(draft.coverage.state, expected);
    assert.equal(draft.runs.length, Number(head_branch === 'main' && head_sha === sha));
    if (head_branch === 'other') assert.equal(draft.coverage.otherBranches, 1);
  }
});

test('closing references need an explicit final page, unique cursors and unique typed identities', async () => {
  const node = { number: 1, repository: { nameWithOwner: 'o/r' } };
  const more = { nodes: [node], pageInfo: { hasNextPage: true, endCursor: 'abc' } };
  const last = { nodes: [], pageInfo: { hasNextPage: false } };
  for (const connections of [[{ nodes: [] }], [{ ...last, pageInfo: {} }], [more], [{ ...more, pageInfo: { hasNextPage: true } }, last], [last, last], [more, { ...more, nodes: [] }, last], [more, { ...last, nodes: [node] }], [{ ...last, nodes: [{ ...node, number: 0 }] }]]) {
    const run = () => ({ stdout: JSON.stringify(connections.map(closingIssuesReferences => ({ data: { repository: { pullRequest: { closingIssuesReferences } } } }))) });
    const ctx = { owner: 'o', repo: 'r', number: 2 };
    await assert.rejects(fetchClosingIssueReferences({ ...ctx, prNumber: 2, run }));
    assert.equal(await lookupPullRequestIssue(ctx, { body: '' }, run), undefined);
  }
});

test('repeated completed steps contribute late counters once, including across snapshots', () => {
  const tracker = createAntigravityUsageTracker();
  const step = (id, usage) => tracker.step({ state: 'DONE', step_id: id, usage });
  step(1, { input_tokens: 80 });
  step(1, { input_tokens: 80, output_tokens: 23 });
  step(1, { output_tokens: 20 });
  assert.equal(tracker.totals().outputTokens, 23);
  tracker.result({ usage: { input_tokens: 80, output_tokens: 23 } });
  step(2, { input_tokens: 4, output_tokens: 3 });
  step(1, { input_tokens: 80, output_tokens: 23 });
  assert.equal(tracker.totals().inputTokens, 84);
  assert.equal(tracker.totals().outputTokens, 26);
});

test('typed clock sleep without arguments is observable until its own completion', async () => {
  let now = 1000000,
    latest;
  const observer = createWorkerCheckpoint(
    async run => ({ run, ci: 'running', pushed: 'a'.repeat(40) }),
    e => {
      latest = workerEvidence(e);
    },
    () => now
  );
  observer.observe({ type: 'item.completed', item: { type: 'command_execution', command: 'gh run view 52315489031', exit_code: 0 } }, true);
  const item = { id: 'item_121', type: 'tool_call', tool: 'sleep' };
  observer.observe({ type: 'item.started', item });
  observer.observe({ type: 'item.completed', item: { id: 'other', type: 'tool_call' } }, true);
  now += 660000;
  await observer.sample();
  assert.match(formatWorker(latest, now), /sleep observed.*deadline unknown/i);
  assert.equal(latest.run, 52315489031);
  observer.observe({ type: 'item.completed', item }, true);
  assert.equal(latest.wait, undefined);
});
