/** @hive-mind-test-suite default,pr-essential */
import { SolveDependencyTracker, createItemTarget } from '../src/lib/telegram/solve/dependencies.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createIsolationAwareQueueCallback } from '../src/lib/telegram/isolation.mjs';
import { queueItemToTask, restoreQueuedTasks, sessionToTask } from '../src/lib/telegram/state/instance-state.mjs';
import { serializeSessionInfo } from '../src/lib/sessions/store.mjs';
import { buildExecuteAndUpdateMessage } from '../src/lib/telegram/messages/telegram-command-execution.mjs';
import { createQueueExecuteCallback, SolveQueue } from '../src/lib/telegram/solve/queue.mjs';
import { SolveQueueItem } from '../src/lib/telegram/solve/queue.item.mjs';
import { getScreenExitMarkerPath, readScreenExitMarker } from '../src/lib/cli/start-screen-exit-marker.mjs';
import { withEditReceipt } from './helpers/telegram-receipt.mjs';

const url = 'https://github.com/example/repo/issues/1';
const ctx = { chat: { id: 12 }, message: { message_id: 18, business_connection_id: 'branch', message_thread_id: 8 } };
const messageInfo = { chatId: 12, messageId: 19, messageThreadId: 8 };

for (const legacy of [false, true]) {
  test(`queue restart retains the command and status IDs through isolated launch (legacy=${legacy})`, async () => {
    for (const command of ['solve', 'fix', 'task']) {
      for (const backend of ['screen', 'tmux', 'docker']) {
        const task = queueItemToTask({ status: 'queued', command, url, args: [url], messageInfo, ctx });
        assert.equal(task.replyToMessageId, 18);
        if (legacy) delete task.replyToMessageId;
        const {
          restored: [item],
        } = await restoreQueuedTasks({
          tasks: { job: task },
          queue: { enqueue: options => options },
          telegram: { restoreReceipt: async () => ({ route: { msg: 18, business: 'branch' } }) },
        });
        assert.equal(item.ctx.message.message_id, 18);
        const captured = [];
        const launch = createIsolationAwareQueueCallback(
          backend,
          { generateSessionId: () => 'session', executeWithIsolation: async () => ({ success: true, executionUuid: 'exec' }) },
          (name, info) => captured.push(serializeSessionInfo(info)),
          null,
          false,
          null,
          () => {}
        );
        await launch(item);
        assert.equal(captured.length, 2);
        for (const record of captured) {
          for (const snapshot of [record, sessionToTask('session', record)]) {
            assert.equal(snapshot.replyToMessageId, 18);
            assert.equal(snapshot.messageId, 19);
            assert.equal(snapshot.chatId, 12);
            assert.equal(snapshot.messageThreadId, 8);
            assert.equal(snapshot.businessConnectionId, 'branch');
          }
        }
      }
    }
  });
}

async function dispatch(result, queued, runner) {
  const launched = [],
    tracked = [],
    edits = [],
    finished = [],
    removed = [];
  const track = (name, info) => tracked.push({ name, info: { ...info } });
  const untrack = name => removed.push(name);
  const request = {
    chat: ctx.chat,
    message: { message_id: 18 },
    intake: { launch: session => launched.push(session), finish: state => finished.push(state) },
    telegram: {
      editMessageText: withEditReceipt(async (chatId, messageId, _, text) => {
        edits.push([messageId, text]);
        return { chat: { id: chatId }, message_id: messageId, reply_to_message: { message_id: 18 } };
      }),
    },
  };
  const start = async () => result;
  const item = new SolveQueueItem({ url, args: [url], ctx: request });
  if (queued) {
    const executeCallback = createIsolationAwareQueueCallback(runner ? 'docker' : null, runner, track, createQueueExecuteCallback(start, track), false, null, untrack);
    const queue = new SolveQueue({ autoStart: false, executeCallback });
    item.messageInfo = { chatId: 12, messageId: 19 };
    item.setStarting();
    try {
      await queue.executeItem(item);
      assert.equal(queue.stats.totalCompleted, launched.length);
    } finally {
      queue.stop();
    }
  } else {
    const execute = buildExecuteAndUpdateMessage({
      resolveIsolation: async () => (runner ? { backend: 'docker', runner } : null),
      executeStartScreen: start,
      trackSession: track,
      untrackSession: untrack,
      formatStartingWorkSessionMessage: () => 'starting',
      formatExecutingWorkSessionMessage: () => 'executing',
    });
    await execute(request, { chat: ctx.chat, message_id: 19 }, 'solve', [url], '');
  }
  return { launched, tracked, edits, finished, removed, item };
}
for (const queued of [false, true]) {
  test(`plain screen launch requires a positive, unique receipt (queued=${queued})`, async () => {
    for (const result of [{ success: true, output: 'Creating screen session: tentative' }, { success: true, output: 'session: one\nscreen -R two' }, { success: true, output: 'warning session: stale' }, { success: 'false', output: 'session: wrong' }, { success: true, sessionId: 'unknown' }, undefined]) {
      const { launched, tracked, edits, finished } = await dispatch(result, queued);
      assert.deepEqual(launched, []);
      assert.deepEqual(finished, []);
      assert.deepEqual(tracked, []);
      assert.equal(edits.length, 1);
      assert.equal(edits[0][0], 19);
      assert.match(edits[0][1], /unconfirmed/i);
    }
  });

  test(`screen markers belong to this launch (queued=${queued})`, async () => {
    const name = 'solve-example-repo-1';
    const path = getScreenExitMarkerPath(name);
    for (const marker of [path, '/unrelated', path + '\nExit status file: /unrelated']) {
      const { tracked, launched } = await dispatch({ success: true, output: `Started solve in detached screen session: ${name}\nExit status file: ${marker}\nTo attach to this session, run: screen -R ${name}` }, queued);
      assert.deepEqual(launched, [name]);
      assert.equal(tracked[0].info.exitMarkerPath, marker === path ? path : undefined);
    }
  });

  test(`mismatched isolation results keep the pending session for reconciliation (queued=${queued})`, async () => {
    for (const result of [undefined, new Error('lost receipt'), { success: true, sessionId: 'different' }, { success: 'false' }]) {
      const { launched, tracked, edits, finished, removed, item } = await dispatch(null, queued, {
        generateSessionId: () => 'expected',
        executeWithIsolation: async () => {
          if (result instanceof Error) throw result;
          return result;
        },
      });
      assert.deepEqual(launched, []);
      assert.deepEqual(finished, []);
      assert.deepEqual(removed, []);
      if (queued) {
        const tracker = new SolveDependencyTracker({ isSessionActive: names => names.has('expected') });
        assert.equal(tracker.getTargetState(createItemTarget(item)).state, 'active');
      }
      assert.equal(tracked.length, 1);
      assert.equal(tracked[0].info.launchPending, true);
      assert.match(edits.at(-1)[1], /unconfirmed/i);
    }
  });
}
test('an invalid shell exit status is never a completed screen attempt', async () => {
  for (const raw of ['256\n', '0.1', '999999999999999999999', '0\n1\n']) assert.equal(await readScreenExitMarker('marker', { readFile: async () => raw }), null);
});

test('an uncertain dispatch only moves to started history on an identified completion', async () => {
  const launched = [];
  const item = new SolveQueueItem({ url, ctx: { intake: { launch: name => launched.push(name) } } });
  const queue = new SolveQueue({
    autoStart: false,
    executeCallback: async candidate => {
      candidate.sessionName = 'reserved';
    },
  });
  try {
    item.setStarting();
    await queue.executeItem(item);
    assert.equal(queue.recordSessionCompletion({ sessionName: 'different', url, exitCode: 0 }), null);
    assert.equal(queue.recordSessionCompletion({ sessionName: 'reserved', url, exitCode: null }), null);
    assert.equal(queue.stats.totalCompleted, 0);
    assert.equal(queue.stats.totalFailed, 1);
    for (let i = 0; i < 2; i++) assert.equal(queue.recordSessionCompletion({ sessionName: 'reserved', url, exitCode: 1, status: 'failed' }), item);
    await Promise.resolve();
    assert.deepEqual(launched, ['reserved']);
    assert.equal(queue.stats.totalCompleted, 1);
    assert.equal(queue.stats.totalFailed, 0);
    assert.equal(queue.failed.length, 0);
    assert.equal(item.sessionOutcome.failed, true);
  } finally {
    queue.stop();
  }
});
