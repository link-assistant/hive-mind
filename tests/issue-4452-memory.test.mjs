/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import test from 'node:test';
import { observeMemory, publishMemoryReports } from '../src/lib/sessions/memory-report.mjs';

for (const [fixture, main] of [
  ['fc9d4942', false],
  ['bed015b5', false],
  ['1c249645', false],
  ['53946b31', true],
  ['91426a7d', true],
  ['#4427', false],
  ['#36', null],
  ['#222', null],
]) {
  test('ordered OOM delivery across restore ' + fixture, async () => {
    let session = {};
    const cards = new Map();
    const target = 'https://github.com/test/repository/pull/1';
    const publish = async ({ body, commentUrl }) => {
      const url = commentUrl || target + '#issuecomment-' + (cards.size + 1);
      cards.set(url, body);
      return { posted: true, url };
    };
    const status = { cgroupMemory: { oomKills: 2, peakBytes: 2079809536, limitBytes: 2079809536 } };
    observeMemory(session, status, { running: true });
    assert.equal(await publishMemoryReports(session, { publish }), false);
    session.resolvedPullRequestUrl = target;
    let failed = false;
    await publishMemoryReports(session, {
      publish: async () => {
        failed = true;
        return { posted: false };
      },
    });
    assert.equal(failed, true);
    assert.equal(cards.size, 0);
    await publishMemoryReports(session, { publish });
    assert.match([...cards.values()][0], /⚠️ Container memory limit reached. The session is still running./);
    session = JSON.parse(JSON.stringify(session));
    const code = main === null ? 0 : main ? 137 : 1;
    const item = observeMemory(session, { ...status, exitCode: code, exitEvidence: { mainOom: main } }, { exitCode: code });
    await publishMemoryReports(session, { publish });
    assert.equal(cards.size, 1);
    if (main !== null && fixture !== '#4427') {
      item.startedAt = '2026-12-27T09:19:14.834Z';
      item.interrupted = true;
      await publishMemoryReports(session, { publish });
      assert.equal(cards.size, 2);
      assert.match([...cards.values()][1], /AI Work Session Started[\s\S]*#issuecomment-1\)/);
      item.outcome = 'completed successfully';
      await publishMemoryReports(session, { publish });
    } else assert.equal(cards.size, 1);
    await publishMemoryReports(JSON.parse(JSON.stringify(session)), { publish: () => assert.fail('duplicate') });
    assert.doesNotMatch([...cards.values()].join('\n'), /Solution Draft Failed|diagnostics|session-kill-notice/);
  });
}
test('same-execution recovery ignores previous cgroup samples and reports positive deltas', () => {
  const session = { memoryKillBaseline: 2, killRecoveryAttempts: 1 };
  assert.equal(observeMemory(session, { cgroupMemory: { oomKills: 2 } }), null);
  assert.equal(observeMemory(session, { cgroupMemory: { oomKills: 4 } }).delta, 2);
});
