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

import { resumeAfterToolKill } from '../src/lib/cli/solve/tool-kill-resume.mjs';
import { monitorOwnsInterruption } from '../src/lib/cli/solve/memory-interruption.mjs';
import { streamWithRouterAuthenticationGuard } from '../src/lib/router/command-stream.mjs';
import { reconcileToolMemory } from '../src/lib/sessions/memory-report.mjs';
import { parseRecoveryLogEvent } from '../src/lib/sessions/recovery-lifecycle.mjs';

const killed = { success: false, errorInfo: { exitCode: 137, oomKillDelta: 2, cgroupMemory: { before: { oomKills: 0 }, after: { oomKills: 2 } } } };
const managed = { HIVE_MIND_PARENT_SESSION_ID: 'task' };
test('only a managed interruption with new cgroup evidence defers its terminal upload', () => {
  assert.equal(monitorOwnsInterruption(killed, managed), true);
  for (const errorInfo of [{ exitCode: 137 }, { ...killed.errorInfo, exitCode: 1 }, { ...killed.errorInfo, oomKillDelta: 0 }]) assert.equal(monitorOwnsInterruption({ errorInfo }, managed), false);
  assert.equal(monitorOwnsInterruption(killed, {}), false);
});
for (const prNumber of [178, 82, 91, 38, 32]) {
  test('tool recovery publishes before and after confirmed output #' + prNumber, async () => {
    const comments = new Map();
    let atStart;
    const result = await resumeAfterToolKill({
      toolResult: killed,
      argv: { tool: 'codex' },
      env: { HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' },
      $: () => {},
      owner: 'test',
      repo: 'repo',
      prNumber,
      postComment: async ({ body, commentId }) => {
        const id = String(commentId || comments.size + 1);
        comments.set(id, body);
        return { ok: true, commentId: id };
      },
      runIteration: async () => {
        assert.equal(comments.size, 1);
        const stream = streamWithRouterAuthenticationGuard({ tool: 'codex', command: { stream: () => [{ type: 'stdout' }, { type: 'stdout' }] }, env: {} });
        for await (const chunk of stream) if (chunk.type === 'stdout') atStart ??= [...comments.values()];
        return { success: true };
      },
    });
    assert.equal(result.toolResult.success, true);
    assert.equal(atStart.length, 2);
    assert.match(atStart[0], /Solution Draft Log/);
    assert.match(atStart[1], /AI Work Session Started[\s\S]*#issuecomment-1/);
    assert.equal(comments.size, 2);
    assert.match(comments.get('2'), /completed successfully/);
  });
}
test('nested tool recovery leaves delivery to its monitor and refuses unrelated log events', async () => {
  const session = {};
  const status = killed.errorInfo.cgroupMemory;
  observeMemory(session, { cgroupMemory: status.after }, { running: true });
  const records = [];
  await resumeAfterToolKill({
    toolResult: killed,
    argv: { tool: 'codex' },
    env: { ...managed, HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' },
    $: () => {},
    owner: 'test',
    repo: 'repo',
    prNumber: 178,
    postComment: async () => records.push('duplicate'),
    log: async body => records.push(body),
    runIteration: async () => {
      throw new Error('preflight refused');
    },
  });
  assert.ok(!records.includes('duplicate'));
  const event = parseRecoveryLogEvent(records.join('\n'));
  assert.equal(reconcileToolMemory(session, { ...event, memory: { ...event.memory, kills: 1 } }), false);
  assert.equal(reconcileToolMemory(session, event), true);
  assert.equal(session.memoryReports[0].startedAt, undefined);
  assert.equal(session.memoryReports[0].stopped, true);
});

import { startMemoryTrace, finishMemoryTrace } from '../src/lib/sessions/monitor/memory-trace.mjs';
import { mkdtemp, readFile, writeFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
test('partial trace can finish after resume without consuming new output or blocking the start comment', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'partial-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'worker.log');
  await writeFile(logPath, 'attempt one\n');
  const session = { resolvedPullRequestUrl: 'https://github.com/test/repo/pull/178' };
  const item = observeMemory(session, { cgroupMemory: { oomKills: 1 } }, { running: true, attach: true });
  const posts = new Map();
  const pending = Promise.withResolvers();
  let captured;
  const options = {
    persist: () => {},
    logPath,
    attachLog: async options => {
      captured = await readFile(options.logFile, 'utf8');
      await pending.promise;
      return { links: '[partial trace](https://example.org/trace)' };
    },
    publish: async ({ body, commentUrl }) => {
      const url = commentUrl || session.resolvedPullRequestUrl + '#issuecomment-' + (posts.size + 1);
      posts.set(url, body);
      return { url, posted: true };
    },
  };
  await publishMemoryReports(session, options);
  await startMemoryTrace(session, item, options);
  await appendFile(logPath, 'attempt two\n');
  item.startedAt = '2026-12-26T16:12:03Z';
  item.interrupted = true;
  await publishMemoryReports(session, options);
  assert.equal(posts.size, 2);
  assert.match(posts.get(item.warningUrl), /pending/);
  pending.resolve();
  await finishMemoryTrace(session, options);
  assert.equal(captured, 'attempt one\n');
  assert.equal(posts.size, 2);
  assert.match(posts.get(item.warningUrl), /partial trace/);
});

test('an ambiguous GitHub create is reconciled before retry after a restart', async () => {
  const target = 'https://github.com/example/repo/pull/178';
  const session = { resolvedPullRequestUrl: target, memoryReports: [{ number: 1, observedAt: '2026-12-27T01:00:00Z', running: true }] };
  let creates = 0;
  let edits = 0;
  let snapshot;
  let receipt;
  const runCommand = async (_, args) => {
    if (args[0] === 'pr') {
      creates++;
      receipt = JSON.parse(snapshot).memoryReports[0].warningReceipt;
      return { code: 1, stderr: 'connection reset' };
    }
    if (args[1] === 'user') return { code: 0, stdout: '123' };
    if (args.includes('--paginate')) {
      assert.equal(args[1], 'repos/example/repo/issues/178/comments');
      assert.ok(args.at(-1).includes(receipt));
      assert.ok(args.at(-1).includes('.user.id == 123'));
      return { code: 0, stdout: '78' };
    }
    assert.equal(args[1], 'repos/example/repo/issues/comments/78');
    edits++;
    return { code: 0, stdout: target + '#issuecomment-78' };
  };
  assert.equal(
    await publishMemoryReports(session, {
      runCommand,
      persist: () => {
        snapshot = JSON.stringify(session);
      },
    }),
    false
  );
  const resumed = JSON.parse(snapshot);
  assert.equal(await publishMemoryReports(resumed, { runCommand }), true);
  assert.equal(resumed.memoryReports[0].warningUrl, target + '#issuecomment-78');
  assert.equal(creates, 1);
  assert.equal(edits, 1);
});

test('failure to write a new receipt prevents the external side effect', async () => {
  const item = { number: 1, running: true };
  const session = { resolvedPullRequestUrl: 'https://github.com/example/repo/pull/36', memoryReports: [item] };
  const options = { persist: () => false, publish: () => assert.fail('untracked external write') };
  assert.equal(await publishMemoryReports(session, options), false);
  assert.equal(await publishMemoryReports(session, options), false);
  assert.equal(item.pending, true);
  assert.equal(item.warningReceipt, undefined);
});

import { freshInterruption } from '../src/lib/cli/solve/memory-interruption.mjs';

test('4427 preserved solver telemetry has one fresh interruption and no fresh kill during upload', async () => {
  const evidence = JSON.parse(await readFile(new URL('../dev/log/issues/4452/pulls/4453/4427.json', import.meta.url)));
  const kills = sample => ({ oomKills: sample.OomKills, peakBytes: sample.MemPeakBytes, limitBytes: sample.MemLimitBytes });
  const classify = (from, to) => freshInterruption({ errorInfo: { exitCode: evidence.toolExit.code, oomKillDelta: to.OomKills - from.OomKills, cgroupMemory: { before: kills(from), after: kills(to) } } });
  const [start, clone, agent, upload, , finish] = evidence.samples;
  assert.equal(classify(start, clone), false);
  assert.equal(classify(clone, agent), true);
  assert.equal(classify(upload, finish), false);
  const warning = observeMemory({ memoryKillBaseline: clone.OomKills }, { cgroupMemory: kills(agent) }, { exitCode: 1 });
  assert.equal(warning.peak, 2079821824);
  assert.equal(warning.delta, 2);
});

import { sessionEvidence } from '../src/hive-manager/task/lib/session-evidence.mjs';
for (const [target, fragment, author] of [
  ['https://gitlab.com/group/project/-/merge_requests/8', '#note_', '55'],
  ['https://bitbucket.org/group/project/pull-requests/8', '#comment-', '{11111111-2222-3333-4444-555555555555}'],
]) {
  test('reconcile a lost native receipt, then edit both comments ' + target, async () => {
    const cards = [];
    let session = { resolvedPullRequestUrl: target, memoryReports: [{ number: 1, interrupted: true, startedAt: '2026-12-27T01:00:00Z', attachment: 'pending' }] };
    const runCommand = async (_, raw) => {
      const args = raw.slice(raw.findIndex(arg => arg === 'pr' || arg === 'api'));
      if (args[0] === 'pr') {
        cards.push(await readFile(args.at(-1), 'utf8'));
        return cards.length === 1 ? { code: 1, stderr: 'lost response' } : { code: 0, stdout: target + fragment + cards.length };
      }
      if (args[1] === 'user') return { code: 0, stdout: author };
      if (args.includes('--paginate')) {
        assert.equal(args[1], 'repos/group/project/pulls/8/conversation');
        assert.ok(args.at(-1).includes(author));
        assert.ok(args.at(-1).includes(cards[0].match(/hive-receipt [0-9a-f-]+/)[0]));
        return { code: 0, stdout: '1' };
      }
      const id = Number(args[1].split('/').pop());
      assert.equal(args[1], 'repos/group/project/pulls/8/conversation/' + id);
      cards[id - 1] = JSON.parse(await readFile(args[args.indexOf('--input') + 1], 'utf8')).body;
      return { code: 0, stdout: target + fragment + id };
    };
    assert.equal(await publishMemoryReports(session, { runCommand }), false);
    session = globalThis.structuredClone(session);
    assert.equal(await publishMemoryReports(session, { runCommand }), true);
    Object.assign(session.memoryReports[0], { attachment: 'unavailable', outcome: 'completed successfully' });
    assert.equal(await publishMemoryReports(session, { runCommand }), true);
    assert.equal(cards.length, 2);
    assert.match(cards[0], /unavailable/);
    assert.ok(cards[1].includes(target + fragment + '1'));
    assert.match(cards[1], /completed successfully/);
    assert.equal(sessionEvidence(session).memoryReports[0].startUrl, target + fragment + '2');
  });
}
