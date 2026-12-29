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
