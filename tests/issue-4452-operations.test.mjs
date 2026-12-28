/** @hive-mind-test-suite default */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCommandArgs } from '../src/lib/telegram/solve/command.mjs';
import { buildFixCommandArgs } from '../src/lib/telegram/commands/telegram-fix-args.mjs';
import { registerStartStopCommands } from '../src/lib/telegram/commands/telegram-start-stop-command.mjs';
import { taskKey, taskOperation } from '../src/lib/sessions/task-operation.mjs';
import { createSessionRegistryQueries } from '../src/lib/sessions/monitor/queries.mjs';
import { sessionEvidence } from '../src/hive-manager/task/lib/session-evidence.mjs';
import { createKeyClaims } from '../src/lib/telegram/background-task.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';
import { collectExecutingItems } from '../src/lib/telegram/solve/queue.helpers.mjs';
import { restoreQueuedTasks, snapshotTasks } from '../src/lib/telegram/state/instance-state.mjs';

const url = 'https://github.com/link-foundation/gh-manager';
const solve = { url, tool: 'codex', command: 'codex', args: parseCommandArgs('/codex ' + url + ' —think medium —auto-merge') };
const fix = { url, tool: 'codex', command: 'fix', args: buildFixCommandArgs('/fix —update-all-dependencies ' + url + ' —think medium').args };
const alias = 'https://github.com/Link-Foundation/GH-manager.git/';
for (const order of [
  [solve, fix],
  [fix, solve],
]) {
  test('independent claims, pending, restored and running with ' + order[0].command + ' first', async () => {
    const claims = createKeyClaims();
    const queue = new SolveQueue({ autoStart: false });
    const activeSessions = new Map();
    const queries = createSessionRegistryQueries({ activeSessions, normalizeSessionUrl: value => value, isNonIsolationSessionActive: () => true });
    const submit = async task => {
      const operation = taskOperation(task);
      const release = claims.claim(taskKey(task.url, operation));
      if (!release) return null;
      try {
        if (queue.findLaunchConflict(task.url, [], operation) || (await queries.hasActiveSessionForUrlAsync(task.url, false, { operation })).isActive) return null;
        return queue.enqueue(task);
      } finally {
        release();
      }
    };
    const [one, two, duplicate] = await Promise.all([...order, { ...order[0], url: alias }].map(submit));
    assert.equal(duplicate, null);
    assert.notEqual(one.id, two.id);
    assert.deepEqual(queue.queue.map(taskOperation).sort(), ['solve', 'update-all-dependencies']);
    assert.equal(await submit({ ...order[1], url: alias }), null);
    const launches = [];
    const restored = new SolveQueue({
      autoStart: false,
      executeCallback: async item => {
        launches.push(item.operation);
        activeSessions.set(item.id, item);
        return { success: true, sessionId: item.id };
      },
    });
    const tasks = snapshotTasks({ queue });
    await restoreQueuedTasks({ tasks, queue: restored, strict: true });
    assert.equal(restored.queue.length, 2);
    for (const item of [...restored.queue]) {
      assert.equal(restored.findLaunchConflict(alias, [], item.operation), item);
      restored.getToolQueue(item.tool).shift();
      restored.processing.set(item.id, item);
      await restored.executeItem(item);
      const running = await queries.hasActiveSessionForUrlAsync(alias, false, { operation: item.operation });
      assert.equal(running.sessionName, item.id);
      assert.equal(sessionEvidence(item).operation, item.operation);
    }
    assert.deepEqual(launches.sort(), ['solve', 'update-all-dependencies']);
    assert.equal(collectExecutingItems({ sessionItems: [...activeSessions.values()], tool: 'codex' }).length, 2);
    restored.recordSessionCompletion({ sessionName: two.id, exitCode: 0 });
    assert.ok(activeSessions.get(two.id).sessionOutcome);
    assert.ok(!activeSessions.get(one.id).sessionOutcome);
  });
}
test('an ambiguous URL stop requires an explicit task ID', async () => {
  const queue = new SolveQueue({ autoStart: false });
  const first = queue.enqueue(solve);
  const second = queue.enqueue(fix);
  const replies = [];
  const { handleStopCommand } = registerStartStopCommands({ command() {} }, { getActiveSessions: () => [], getSolveQueue: () => queue, isOldMessage: () => false, safeReply: async (_, text) => replies.push(text) });
  const stop = target => handleStopCommand({ chat: { type: 'private' }, message: { text: '/stop ' + target } });
  await stop(url);
  assert.match(replies[0], /Multiple operations/);
  assert.equal(queue.queue.length, 2);
  await stop(second.id);
  assert.deepEqual(queue.queue, [first]);
  assert.equal(queue.findRecentByUrl(alias), second);
  assert.equal(queue.findRecentByUrl(alias, second.operation), second);
  assert.equal(queue.findRecentByUrl(alias, first.operation), null);
  assert.equal(taskOperation({ command: 'fix', args: ['–update-all-dependencies'] }), second.operation);
  assert.notEqual(taskOperation({ command: 'fix', args: [] }), second.operation);
});

test('automatic recovery keys active owners by operation and canonical target in either order', async () => {
  const { recoveryBlocked } = await import('../src/recovery/ownership.mjs');
  for (const [sessionInfo, other] of [
    [solve, fix],
    [fix, solve],
  ]) {
    const check = entry => recoveryBlocked({ sessionName: 'recovering', sessionInfo, others: () => [entry] });
    assert.equal(await check(other), null);
    assert.equal(await check({ ...other, url: alias }), null);
    const restored = { operation: taskOperation(sessionInfo), url: alias, sessionId: 'matching-session' };
    assert.match(await check(restored), new RegExp('tracking.*' + restored.operation));
    assert.equal(await check({ ...restored, completionNotifiedAt: new Date() }), null);
    assert.equal(await check({ ...restored, retainedForResume: true }), null);
    assert.match(await check({ ...restored, retainedForResume: true, completionNotifiedAt: new Date(), explicitResumePending: true }), /tracking/);
  }
});
test('pause and resume by URL cannot choose the wrong operation', async () => {
  const { registerPauseResumeCommands } = await import('../src/lib/telegram/commands/telegram-pause-resume-command.mjs');
  const entries = [solve, fix].map(item => ({ sessionName: item.command, sessionInfo: { ...item, requesterUserId: 42, isolationBackend: 'docker' } }));
  const actions = [],
    replies = [];
  const act = async id => {
    actions.push(id);
    return { success: true, sessionId: id };
  };
  const handlers = registerPauseResumeCommands({ command() {} }, { safeReply: async (_, text) => replies.push(text), monitor: { getActiveSessions: () => entries, findStoppableSessionByUrl: () => entries[0], findTrackedSessionByIdentifier: name => entries.find(x => x.sessionName === name), pauseTrackedSession: act, resumeStoppedSession: act } });
  const invoke = (command, target) => handlers[command]({ chat: { type: 'private' }, from: { id: 42 }, message: { text: '/' + command + ' ' + target } });
  for (const command of ['pause', 'resume']) {
    await invoke(command, url);
    assert.deepEqual(actions, []);
    assert.match(replies.at(-1), /update-all-dependencies/);
    await invoke(command, 'fix');
    assert.deepEqual(actions.splice(0), ['fix']);
  }
});
