/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileStop, stopCode } from '../src/lib/sessions/stop-outcome.mjs';
import { buildCiStopExtraSection } from '../src/lib/telegram/ci-stop-telegram.mjs';
import { partitionQueueHistory } from '../src/lib/telegram/solve/queue.helpers.mjs';
import { summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';

for (const [reason, repo, pr, issue, time] of [
  ['ci_approval_required', 'linksplatform/Memory', 223, 222, '2026-12-27T16:16:08Z'],
  ['unverified_issue_links', 'link-foundation/start', 291, 302, '2026-12-26T23:17:47Z'],
]) {
  test(repo + ' keeps historical stop and reports later merge once', async () => {
    const text = '🛑 Automation stopped [' + reason + ']: historical\n';
    const base = 'https://github.com/' + repo;
    const info = { messageId: 42, completionExitCode: 1, resolvedPullRequestUrl: base + '/pull/' + pr, resolvedIssueUrl: base + '/issues/' + issue };
    assert.equal(stopCode(text), reason);
    assert.equal(stopCode(JSON.stringify({ quoted: text })), undefined);
    const readFile = async () => text;
    await buildCiStopExtraSection('log', { readFile, onStop: stop => (info.stopOutcome = stop) });
    assert.equal(info.stopOutcome.reason, reason);
    const edits = [];
    const options = { lookup: async () => ({ mergedAt: time }), edit: async body => edits.push(body), record: () => {}, persist: () => {} };
    await reconcileStop(info, options);
    await reconcileStop(globalThis.structuredClone(info), options);
    assert.equal(edits.length, 1);
    const { failed } = partitionQueueHistory({ completed: [{ ...info, sessionOutcome: { failed: true, exitCode: 1, stopOutcome: info.stopOutcome } }] });
    const evidence = summarizeTaskEvidence({ text, available: true }, { exitCode: 1, stopOutcome: info.stopOutcome });
    assert.deepEqual(evidence.stopOutcome, info.stopOutcome);
    assert.equal(failed[0].resolvedPullRequestUrl, info.resolvedPullRequestUrl);
    for (const body of [failed[0].error, edits[0], await buildCiStopExtraSection('log', { readFile, pullRequestState: { mergedAt: time } })]) {
      assert.ok(body.includes(reason.replaceAll('_', ' ')), body);
      assert.ok(body.includes(new Date(time).toISOString()));
      assert.doesNotMatch(body, /manual action|approve workflow|resume/i);
    }
  });
}

test('a later merge stays pending without its task card or a durable lookup and edit receipt', async () => {
  const { remainingDelivery } = await import('../src/lib/sessions/monitor/delivery.mjs');
  const info = { url: 'https://github.com/example/project/pull/34', replyToMessageId: 11, stopOutcome: { reason: 'ci_approval_required' } };
  const merge = { mergedAt: '2026-12-27T16:16:08Z', headSha: 'a'.repeat(40) };
  const writes = [];
  const edits = [];
  const options = {
    now: 0,
    lookup: async () => merge,
    edit: async body => edits.push(body),
    record: () => {},
    persist: async () => {
      writes.push(globalThis.structuredClone(info.stopOutcome));
      return true;
    },
  };
  await reconcileStop(info, options);
  assert.equal(edits.length, 0);
  assert.equal(info.stopOutcome.delivered, undefined);
  assert.equal(info.stopOutcome.pending, 'missing task card');
  const next = remainingDelivery(info);
  assert.equal(next.replyToMessageId, 11);
  next.messageId = 22;
  await reconcileStop(next, { ...options, now: 300000, lookup: assert.fail, persist: async () => false });
  assert.equal(edits.length, 0);
  await assert.rejects(
    reconcileStop(next, {
      ...options,
      now: 600000,
      lookup: assert.fail,
      edit: async () => {
        throw new Error('uneditable');
      },
    }),
    /uneditable/
  );
  assert.ok(remainingDelivery(next));
  await reconcileStop(next, { ...options, now: 900000, lookup: assert.fail });
  assert.equal(edits.length, 1);
  assert.equal(remainingDelivery(next), undefined);
  assert.equal(writes.at(-1).delivered, true);
});

test('an edit cannot follow a stale merge lookup onto a replacement task', async () => {
  const info = { url: 'https://github.com/example/project/pull/34', messageId: 1, stopOutcome: { reason: 'ci_approval_required' } };
  await reconcileStop(info, {
    lookup: async () => {
      info.messageId = 2;
      return { mergedAt: '2026-12-27T16:16:08Z' };
    },
    edit: assert.fail,
    record: assert.fail,
    persist: () => {},
  });
  assert.equal(info.stopOutcome.delivered, undefined);
});

test('manager evidence preserves typed delivery state and rejects untrusted diagnostics', () => {
  const mergedAt = '2026-12-27T16:16:08.000Z';
  const outcome = { reason: 'ci_approval_required', mergedAt, pending: 'missing task card', nextCheck: 300000 };
  const evidence = stopOutcome => summarizeTaskEvidence({ text: '', available: true }, { exitCode: 1, stopOutcome }).stopOutcome;
  assert.deepEqual(evidence({ ...outcome, token: 'private', delivered: 'claimed' }), outcome);
  assert.deepEqual(evidence({ ...outcome, pending: 'private', nextCheck: 'private', delivered: true }), { reason: outcome.reason, mergedAt, delivered: true });
});
