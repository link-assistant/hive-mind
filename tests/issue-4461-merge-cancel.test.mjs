/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MergeQueueProcessor, MergeStatus } from '../src/lib/telegram/merge/queue.mjs';
import { getActiveMergeOperation, registerMergeCommand, clearAllMergeOperations } from '../src/lib/telegram/merge/command.mjs';
import { waitForPRReady } from '../src/lib/telegram/merge/wait.mjs';

test('cancellation while resolving a target never starts the queue, even if the read returned an item', async () => {
  const queue = new MergeQueueProcessor({
    owner: 'o',
    repo: 'r',
    target: { mode: 'issue', url: 'https://github.com/o/r/issues/2', issueNumber: 2 },
    ensureReadyLabel: async () => ({ success: true }),
    resolveMergeTargetItems: async () => {
      queue.cancel();
      return [{ pr: { number: 4 } }];
    },
  });
  const result = await queue.initialize();
  assert.equal(result.success, false);
  assert.match(result.error, /cancel/i);
  assert.equal(queue.items.length, 0);
  assert.equal((await queue.run()).success, false);
  assert.equal(queue.status, MergeStatus.CANCELLED);
});

test('a cancelled probe takes precedence over readiness, and a draft cannot pass on contradictory evidence', async () => {
  const options = { MergeItemStatus: {}, conflictSkipReason: 'conflict', timeoutMs: 1000, pollIntervalMs: 50 };
  for (const [status, observation] of [
    ['cancelled', { cancelled: true }],
    ['draft', { isDraft: true }],
    ['terminal', { terminal: true }],
  ]) {
    const result = await waitForPRReady({}, { pr: { number: 4 } }, { mergeable: true, ...observation }, options);
    assert.equal(result.status, status);
    assert.equal(result.success, false);
  }
});

test('late readiness after progress edit cannot restart a timed-out wait', async () => {
  let now = 10,
    probes = 0;
  const queue = {
    log() {},
    getProgressUpdate() {},
    onProgress() {
      now += 100;
    },
    sleep() {},
    checkPRMergeable() {
      probes++;
      return { mergeable: true };
    },
  };
  const result = await waitForPRReady(queue, { pr: { number: 4 } }, { mergeable: false }, { MergeItemStatus: {}, conflictSkipReason: 'conflict', timeoutMs: 100, pollIntervalMs: 50, now: () => now });
  assert.equal(result.status, 'timeout');
  assert.equal(probes, 0);
});

test('concurrent commands share one reservation and only the current chat and status can cancel it', async t => {
  const callbacks = [];
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const permission = Promise.withResolvers();
  const checking = Promise.withResolvers();
  t.after(() => {
    finish.resolve();
    permission.resolve();
    clearAllMergeOperations();
  });
  let checks = 0,
    cancels = 0,
    runs = 0;
  const queue = {
    status: MergeStatus.IDLE,
    initialize: async () => ({ success: true, count: 1 }),
    run: async () => {
      runs++;
      queue.status = MergeStatus.RUNNING;
      entered.resolve();
      await finish.promise;
    },
    cancel: () => {
      cancels++;
    },
    formatProgressMessage: () => 'Cancelling',
  };
  const bot = {
    command() {},
    action(pattern, fn) {
      callbacks.push({ pattern, fn });
    },
  };
  const { handleMergeCommand } = registerMergeCommand(bot, {
    addBreadcrumb: async () => {},
    isGroupChat: () => true,
    isChatAuthorized: () => true,
    checkPermissions: async () => {
      checks++;
      checking.resolve();
      await permission.promise;
      return { canManageLabels: true };
    },
    ensureLabel: async () => ({ success: true, created: false }),
    createQueue: async () => queue,
  });
  const chat = { id: -12, type: 'group' };
  const message = { text: '/merge https://github.com/o/r', message_id: 8 };
  const answers = [];
  const card = { chat, message_id: 9, reply_to_message: message };
  const ctx = {
    chat,
    message,
    reply: async text => {
      answers.push(text);
      return { ...card, text };
    },
    telegram: { editMessageText: async (_chat, _id, _inline, text) => ({ ...card, text }) },
  };
  const first = handleMergeCommand(ctx);
  await checking.promise;
  const second = handleMergeCommand(ctx);
  await new Promise(resolve => setImmediate(resolve));
  permission.resolve();
  await Promise.all([first, second]);
  await entered.promise;
  assert.equal(checks, 1);
  assert.equal(runs, 1);
  assert.ok(answers.some(text => /already running/.test(text)));
  const op = getActiveMergeOperation('o', 'r');
  const cancel = callbacks.find(item => item.pattern.test('merge_cancel_' + op.id));
  for (const [id, chatId, msg] of [
    ['old', -12, 9],
    [op.id, -13, 9],
    [op.id, -12, 7],
    [op.id, -12, 9],
  ]) {
    await cancel.fn({ ...ctx, match: ['', id], chat: { id: chatId }, callbackQuery: { message: { message_id: msg } }, answerCbQuery: async () => {} });
    assert.equal(cancels, id === op.id && chatId === -12 && msg === 9 ? 1 : 0);
  }
  finish.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(getActiveMergeOperation('o', 'r'), null);
});
