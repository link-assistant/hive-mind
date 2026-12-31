/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPushRejectionExplanation, getForkDefaultBranchDivergenceSnapshot, getRemoteBranchDivergenceSnapshot, shouldTreatPushRejectionAsRemoteSynchronized, synchronizeExistingIssueBranchBeforeAutoPrCreation, shouldPushDefaultBranchToFork } from '../src/lib/github/repositories/branch-divergence.mjs';

const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const ok = stdout => ({ code: 0, stdout });
const partial = { captureStatus: { stdout: 'truncated' } };
const base = { tempDir: '/tmp/repro', branchName: 'main', forkedRepo: 'me/project', upstreamRepo: 'team/project' };
const fake =
  run =>
  options =>
  async (strings, ...values) =>
    run(String.raw(strings, ...values), options);

test('a recovery receipt requires exact object IDs, complete counts and a fresh fetch', async () => {
  const zero = { remoteExists: true, ahead: 0, behind: 0 };
  for (const extra of [{}, { localSha: '123', remoteSha: '123' }, { localSha: sha, remoteSha: sha, fetchError: 'failed' }]) assert.equal(shouldTreatPushRejectionAsRemoteSynchronized({ ...zero, ...extra }), false);
  for (const count of ['0x1', '0 failed', '-0', '0.5', '9007199254740992', '0\n0']) {
    const $ = fake(cmd => ok(cmd.includes('rev-list') ? count : cmd.includes('rev-parse') ? sha : ''));
    const result = await getRemoteBranchDivergenceSnapshot({ ...base, $ });
    assert.ok(result.fetchError);
    assert.equal(shouldTreatPushRejectionAsRemoteSynchronized(result), false);
  }
  for (const phase of ['fetch', 'rev-parse', 'rev-list', 'log']) {
    const $ = fake(cmd => ({ ...ok(cmd.includes('rev-list') ? '0' : cmd.includes('rev-parse') ? sha : ''), ...(cmd.includes('git ' + phase) ? partial : {}) }));
    const result = await getForkDefaultBranchDivergenceSnapshot({ ...base, $ });
    assert.ok(result.fetchError || result.inspectError, phase);
  }
});
test('a fast-forward never reports success before a verified second read', async () => {
  const logs = [];
  let fetches = 0;
  const remote = new URL('https://github.com/me/project');
  remote.username = 'user';
  remote.password = 'private';
  const $ = fake(cmd => {
    if (cmd.includes('--show-current')) return ok('main');
    if (cmd.includes('git fetch') && ++fetches > 1) return { code: 1, stderr: remote.href };
    if (cmd.includes('rev-parse')) return ok(cmd.includes('HEAD') ? sha : other);
    if (cmd.includes('rev-list')) return ok(cmd.includes(sha + '..') || cmd.includes('HEAD..') ? '1' : '0');
    return ok('');
  });
  await assert.rejects(synchronizeExistingIssueBranchBeforeAutoPrCreation({ ...base, $, isContinueMode: true, log: async text => logs.push(text), formatAligned: (...parts) => parts.join(' ') }), /verif/i);
  assert.equal(fetches, 2);
  assert.doesNotMatch(logs.join(' '), /✅|private/);
});
test('an unknown user or malformed fork cannot authorize a push', () => {
  for (const [currentUser, forkedRepo] of [
    [null, 'me/project'],
    ['me', 'me/..'],
    ['me', 'me/'],
    ['me', 'project'],
  ])
    assert.equal(shouldPushDefaultBranchToFork({ currentUser, forkedRepo }).shouldPush, false);
});

test('incomplete or denied fetch never proves a missing branch', async () => {
  for (const result of [
    { code: 128, stdout: "fatal: couldn't find remote ref refs/heads/main", ...partial },
    { code: 1, stdout: 'permission denied' },
  ]) {
    const divergence = await getRemoteBranchDivergenceSnapshot({ ...base, $: fake(() => result) });
    assert.equal(divergence.remoteExists, null);
    assert.doesNotMatch(buildPushRejectionExplanation({ ...base, divergence }).join(' '), /does not exist|remote branch changed/);
  }
});
