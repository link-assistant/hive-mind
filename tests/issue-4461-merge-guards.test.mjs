// @hive-mind-test-suite default,pr-essential
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyMergeError, evaluatePullRequestMergeability } from '../src/lib/github/merge/merge-error-classification.mjs';
import { resolveDraftBlocker, MAX_DRAFT_SELF_HEALS } from '../src/lib/github/merge/auto-merge-guards.mjs';
import { reportSessionStoppedForFeedback } from '../src/lib/github/merge/auto-merge-session-stop.mjs';
import { ensurePullRequestIsReady } from '../src/lib/github/pulls/pr-draft-state.mjs';

const params = { owner: 'example', repo: 'demo', prNumber: 91, log: async () => {}, formatAligned: (...args) => args.join(' ') };
test('a clean diff cannot override provider holds or partial data', () => {
  assert.equal(evaluatePullRequestMergeability(null).mergeable, false);
  const pr = { isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
  for (const override of [{ isDraft: 'false' }, { errors: [{}] }, { error: 'unavailable' }, ...['DRAFT', 'BLOCKED', 'DIRTY', 'BEHIND', 'UNKNOWN', 'UNSTABLE', null].map(mergeStateStatus => ({ mergeStateStatus }))]) assert.equal(evaluatePullRequestMergeability({ ...pr, ...override }).mergeable, false, JSON.stringify(override));
  assert.equal(evaluatePullRequestMergeability(pr).mergeable, true);
});
test('rate limits on merge do not become a permanent permission failure', () => {
  for (const message of ['HTTP 403: secondary rate limit exceeded', 'HTTP 429: slow down']) assert.equal(classifyMergeError(message).category, 'throttled');
  assert.equal(classifyMergeError('HTTP 403: forbidden').category, 'permission');
});
test('bound unsuccessful draft conversions and preserve the stop even with no notice receipt', async () => {
  const state = { draftSelfHealCount: 0 };
  let writes = 0;
  const notices = [];
  const step = () =>
    resolveDraftBlocker({
      ...params,
      state,
      ensureReady: async () => {
        writes++;
        return { ok: false, reason: 'conversion_failed' };
      },
      reportAutomationStop: async notice => {
        notices.push(notice);
        return { posted: false, error: 'unverified' };
      },
    });
  for (let i = 0; i < MAX_DRAFT_SELF_HEALS; i++) await step();
  assert.equal((await step()).action, 'stop');
  assert.equal(writes, MAX_DRAFT_SELF_HEALS);
  assert.equal(notices.length, 1);
  assert.equal(state.draftSelfHealCount, 0);
});
test('only a confirmed log attachment counts toward restart reporting', async () => {
  const args = { ...params, toolResult: {}, argv: { attachLogs: true }, getLogFile: () => '/fixture', reportError: () => {}, cleanErrorMessage: () => 'unavailable', formatToolExecutionFailure: () => '' };
  for (const result of [false, null, undefined, { ok: false }, 'unknown', true]) assert.equal(await reportSessionStoppedForFeedback({ ...args, attachLogToGitHub: async () => result }), result === true);
  assert.equal(
    await reportSessionStoppedForFeedback({
      ...args,
      getLogFile: () => {
        throw new Error('missing');
      },
    }),
    false
  );
});
test('verify draft conversions even with a lost reply and never accept incomplete reads', async () => {
  const before = { state: 'OPEN', isDraft: true, headRefOid: 'a'.repeat(40) };
  const after = { ...before, isDraft: false };
  for (const [initial, readback, code, expected] of [
    [before, after, 0, true],
    [before, after, 1, true],
    [before, after, null, true],
    [before, before, 0, false],
    [before, { ...after, headRefOid: 'b'.repeat(40) }, 0, false],
    [before, { ...after, errors: [{}] }, 0, false],
    [before, { ...after, state: 'CLOSED' }, 0, false],
    [{}, after, 0, false],
    [{ ...before, errors: [{}] }, after, 0, false],
  ]) {
    let writes = 0;
    const $ = async (strings, ...values) => {
      const command = String.raw(strings, ...values);
      if (command.startsWith('gh pr view')) return { code: 0, stdout: JSON.stringify(writes ? readback : initial) };
      if (command.startsWith('gh pr ready')) {
        writes++;
        if (code === null) throw new Error('EOF');
        return { code, stderr: code ? 'EOF' : '' };
      }
      throw new Error('unexpected command');
    };
    const result = await ensurePullRequestIsReady({ ...params, $, force: true });
    assert.equal(result.ok, expected, JSON.stringify({ initial, readback, code, result }));
    assert.equal(writes, initial === before ? 1 : 0);
  }
});
