/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createIsolationAwareQueueCallback } from '../src/lib/telegram/isolation.mjs';
import { queueItemToTask, restoreQueuedTasks, sessionToTask } from '../src/lib/telegram/state/instance-state.mjs';
import { serializeSessionInfo } from '../src/lib/sessions/store.mjs';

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
