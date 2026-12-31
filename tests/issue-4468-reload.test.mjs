/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShutdownHandler } from '../src/lib/telegram/state/lifecycle.mjs';
import { recoverInterruptedStart } from '../src/lib/telegram/state/interrupted-start.mjs';
import { openIntake } from '../src/lib/telegram/state/intake.mjs';
import { snapshotTasks, restoreQueuedTasks } from '../src/lib/telegram/state/instance-state.mjs';
import { stateToStringTree, stringTreeToState } from '../src/lib/telegram/state/state-store.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';
import { createIsolationAwareQueueCallback } from '../src/lib/telegram/isolation.mjs';
import { withEditReceipt } from './helpers/telegram-receipt.mjs';

const url = 'https://github.com/link-assistant/agent/issues/361';
const args = [url, '--think', 'high', '--auto-merge', '--tool', 'codex', '--attach-logs', '--verbose', '--no-tool-check', '--disable-report-issue', '--isolation', 'docker'];
const session = '84afaefe-3b5f-4017-9632-952e51fc4094';
const id = 'solve-1798744076669-blp58gw';

for (const phase of ['selection', 'preparation', 'operator', 'dispatched', 'cancel']) {
  test('bot SIGTERM during ' + phase + ' preserves the authorized /codex request without replaying a dispatch', { timeout: 5000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'reload-'));
    let store = await openIntake(dir);
    t.after(async () => {
      store.close();
      await rm(dir, { recursive: true, force: true });
    });
    const message = { chat: { id: 10 }, message_thread_id: 4, message_id: 11, from: { id: 12 }, text: '/codex ' + url + ' —think high —auto-merge', date: Math.floor(Date.now() / 1000) };
    const update = { update_id: 20, message };
    store.capture(1, [update]);
    const intake = store.begin(1, update);
    assert.ok(intake.claim());
    const controller = new AbortController();
    const edits = [];
    const telegram = {
      editMessageText: withEditReceipt(async (chat, msg, _, text) => {
        edits.push({ chat, msg, text });
        return { message_thread_id: 4, reply_to_message: { message_id: 11 } };
      }),
      restoreReceipt: (key, task) => store.restore(1, key, task),
      reconcileReceipts: tasks => store.reconcile(1, tasks),
    };
    let launches = 0;
    const gate = Promise.withResolvers();
    const runner = {
      supportsDispatchFence: true,
      generateSessionId: () => session,
      async executeWithIsolation(command, original, { signal, onDispatch }) {
        assert.deepEqual(original, args);
        if (phase === 'dispatched' && onDispatch()) launches++;
        gate.resolve();
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        if (phase !== 'dispatched') assert.equal(onDispatch(), false);
        throw signal.reason;
      },
    };
    const queue = new SolveQueue({
      autoStart: false,
      executeCallback: createIsolationAwareQueueCallback(
        'docker',
        runner,
        () => {},
        null,
        false,
        null,
        () => {},
        { signal: controller.signal }
      ),
    });
    const item = queue.enqueue({ id, url, args, tool: 'codex', commandAlias: 'codex', perCommandIsolation: 'docker', ctx: { message, chat: message.chat, from: message.from, telegram, intake } });
    item.messageInfo = { chatId: 10, messageId: 15, messageThreadId: 4 };
    queue.queues.codex.shift();
    item.setStarting();
    queue.processing.set(id, item);
    let work;
    if (phase !== 'selection') {
      work = queue.executeItem(item);
      await gate.promise;
    }
    if (phase === 'cancel') intake.finish('cancelled');
    let tasks;
    const shutdown = createShutdownHandler({
      logger: { event: () => {} },
      cleanup: () => {
        queue.stop({ shutdown: true });
        controller.abort();
        tasks = stringTreeToState(stateToStringTree(snapshotTasks({ queue })));
      },
    });
    await shutdown('SIGTERM');
    await work;
    store.close();
    store = await openIntake(dir);
    const preview = { dir, snapshot: { exists: true, state: { tasks } }, session };
    if (phase === 'operator') {
      assert.equal((await recoverInterruptedStart(preview)).blocker, null);
      assert.equal((await recoverInterruptedStart({ ...preview, apply: true })).requeued, true);
      assert.equal((await recoverInterruptedStart({ ...preview, apply: true })).requeued, false);
    }
    if (phase === 'dispatched' || phase === 'cancel') assert.ok((await recoverInterruptedStart(preview)).blocker);
    if (phase === 'dispatched') {
      assert.match(edits[0].text, /Recovering.*Held for review/);
      assert.equal(queue.failed.length, 0);
    }
    const next = new SolveQueue({
      autoStart: false,
      executeCallback: async task => {
        assert.deepEqual(task.args, args);
        assert.equal(task.tool, 'codex');
        assert.equal(task.perCommandIsolation, 'docker');
        launches++;
        return { success: true, sessionId: session, executionUuid: globalThis.crypto.randomUUID() };
      },
    });
    t.after(() => next.stop());
    const { restored } = await restoreQueuedTasks({ tasks, queue: next, telegram, strict: true });
    if (phase === 'cancel' || phase === 'dispatched') {
      assert.equal(restored.length, 0);
      assert.equal(launches, phase === 'cancel' ? 0 : 1);
      return;
    }
    assert.equal(queue.failed.length, 0);
    assert.equal(restored.length, 1);
    assert.equal(restored[0].id, id);
    if (phase === 'preparation') assert.equal(restored[0].sessionName, session);
    assert.equal(edits[0].chat, 10);
    assert.equal(edits[0].msg, 15);
    assert.match(edits[0].text, /Recovering.*shutdown.*Requeued/);
    assert.equal(restored[0].lastRenderedText != null, true);
    await Promise.all([next.executeItem(restored[0]), next.executeItem(restored[0])]);
    assert.equal(launches, 1);
    assert.equal(store.health().recent[0].state, 'launched');
    assert.equal((await restoreQueuedTasks({ tasks, queue: new SolveQueue({ autoStart: false }), telegram })).restored.length, 0);
  });
}
