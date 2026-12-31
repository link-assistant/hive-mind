/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeStubBot, makeStopCtx, makeStopOptions } from './test-telegram-stop-helpers.mjs';
import { withEditReceipt } from './helpers/telegram-receipt.mjs';
import { registerStartStopCommands } from '../src/lib/telegram/commands/telegram-start-stop-command.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';
import { createIsolationAwareQueueCallback } from '../src/lib/telegram/isolation.mjs';
import { deliveryCode, deliveryOutcome } from '../src/lib/telegram/delivery.mjs';
import { createTelegramLocalThrottleError } from '../src/lib/telegram/rate-limit.mjs';

const url = 'https://github.com/a/b/issues/9';
function setup(edit, overrides = {}) {
  const ctx = makeStopCtx({ text: '/stop', repliedTo: { message_id: 22, text: url }, chatType: 'supergroup' });
  ctx.message.message_thread_id = 6;
  const queue = new SolveQueue({ autoStart: false });
  const edits = [];
  const item = queue.enqueue({
    url,
    tool: 'codex',
    args: [],
    ctx: {
      chat: ctx.chat,
      from: ctx.from,
      message: { message_id: 11, message_thread_id: 6 },
      telegram: {
        editMessageText: withEditReceipt(async (c, id, inline, text) => {
          edits.push({ c, id, text });
          await edit?.(text);
          return { message_thread_id: 6 };
        }),
      },
    },
  });
  item.messageInfo = { chatId: -1001, messageId: 22, messageThreadId: 6 };
  const { handleStopCommand } = registerStartStopCommands(makeStubBot(), makeStopOptions({ getSolveQueue: () => queue, getActiveSessions: () => [], ...overrides }));
  return { ctx, queue, item, edits, stop: () => handleStopCommand(ctx) };
}
for (const mode of ['reply', 'id', 'url', 'command']) {
  test('exact ' + mode + ' cancellation updates one card without sending another confirmation', async () => {
    const { ctx, item, edits, stop } = setup();
    if (mode === 'id') ctx.message.text = '/stop ' + item.id;
    if (mode === 'url') ctx.message.text = '/stop ' + url + '#issuecomment-123';
    if (mode === 'command') ctx.message.reply_to_message.message_id = 11;
    await Promise.all([stop(), stop()]);
    assert.equal(item.status, 'cancelled');
    if (mode === 'reply') await stop();
    assert.equal(edits.length, 1);
    assert.equal(edits[0].id, 22);
    assert.match(edits[0].text, /Cancelled/);
    assert.deepEqual(ctx.replies, []);
  });
}
test('an unrelated card mentioning the issue, another topic or requester cannot cancel it', async () => {
  const { ctx, item, stop } = setup();
  ctx.message.reply_to_message = { message_id: 99, text: 'https://github.com/a/b/pull/10 references ' + url };
  await stop();
  ctx.message.text = '/stop ' + url;
  ctx.message.message_thread_id = 8;
  await stop();
  ctx.message.message_thread_id = 6;
  ctx.from = { id: 65 };
  ctx.telegram.getChatMember = async () => ({ status: 'member' });
  await stop();
  assert.equal(item.status, 'queued');
});
test('ambiguous operations for a URL need an exact id', async () => {
  const { ctx, item, queue, stop } = setup();
  const other = queue.enqueue({ url, command: 'fix', ctx: item.ctx, tool: 'codex' });
  ctx.message.text = '/stop ' + url;
  await stop();
  assert.equal(item.status, 'queued');
  assert.equal(other.status, 'queued');
  assert.match(ctx.replies[0].text, /Multiple operations/);
});
const telegramError = description => Object.assign(new Error(description), { response: { error_code: 400, description } });
test('lost response is verified by repeating the edit', async () => {
  let first = true;
  const { ctx, edits, stop } = setup(() => {
    if (first) {
      first = false;
      throw new Error('lost');
    }
    throw telegramError('Bad Request: message is not modified');
  });
  await stop();
  assert.equal(edits.length, 2);
  assert.equal(ctx.replies.length, 0);
});
test('a deleted original gets one fallback in the same topic anchored to /stop', async () => {
  const { ctx, stop } = setup(() => {
    throw telegramError('Bad Request: message to edit not found');
  });
  await Promise.all([stop(), stop()]);
  assert.equal(ctx.replies.length, 1);
  assert.equal(ctx.replies[0].opts.reply_to_message_id, 7);
  assert.equal(ctx.replies[0].opts.message_thread_id, 6);
});
test('terminal edit runs after an outstanding update and supersedes pending progress', async () => {
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const { queue, item, edits, stop } = setup(async text => {
    if (text === 'Waiting') {
      started.resolve();
      await release.promise;
    }
  });
  const waiting = queue.updateItemMessage(item, 'Waiting');
  await started.promise;
  const obsolete = queue.updateItemMessage(item, 'Starting');
  const cancel = stop();
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await Promise.all([waiting, obsolete, cancel]);
  await queue.updateItemMessage(item, 'Late');
  assert.equal(edits.length, 2);
  assert.match(edits[1].text, /Cancelled/);
});
test('stop during launch identification prevents dispatch', async () => {
  const { queue, item, stop } = setup();
  queue.getToolQueue(item.tool).shift();
  queue.processing.set(item.id, item);
  item.setStarting();
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  item.ctx.intake = {
    identify: () => {
      started.resolve();
      return release.promise;
    },
  };
  let launched = 0;
  queue.executeCallback = createIsolationAwareQueueCallback('docker', { generateSessionId: () => 'session', executeWithIsolation: () => launched++ }, () => {});
  const launch = queue.executeItem(item);
  await started.promise;
  await stop();
  release.resolve();
  await launch;
  assert.equal(launched, 0);
  assert.equal(item.status, 'cancelled');
});
test('local pacing and Telegram responses are distinct', () => {
  const local = createTelegramLocalThrottleError({ method: 'editMessageText', retryAfterMs: 45567 });
  assert.equal(deliveryCode(local), 'local_throttle');
  assert.equal(deliveryOutcome(local), 'deferred');
  assert.equal(deliveryOutcome({ response: { error_code: 429 } }), 'throttled');
});

test('no acknowledgement precedes the durable cancellation receipt', async () => {
  const { item, stop, ctx, edits } = setup();
  const saved = Promise.withResolvers();
  item.ctx.intake = { finish: () => saved.promise };
  const pending = stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(edits.length, 0);
  saved.resolve(false);
  await pending;
  assert.equal(edits.length, 0);
  assert.match(ctx.replies[0].text, /unconfirmed/i);
});

test('a refused repository stop reply does not block a different authorized running task', async () => {
  const stopped = [];
  const repo = 'https://github.com/a/b';
  const ctx = makeStopCtx({ text: '/stop ' + repo });
  const active = [
    { sessionName: 'one', sessionInfo: { url: repo + '/issues/1' } },
    { sessionName: 'two', sessionInfo: { url: repo + '/issues/2', isolationBackend: 'docker' } },
  ];
  const { handleStopCommand } = registerStartStopCommands(
    makeStubBot(),
    makeStopOptions({
      getActiveSessions: () => active,
      safeReply: async (_, text, options) => {
        assert.equal(options.reply_to_message_id, ctx.message.message_id);
        if (text.includes('one')) throw new Error('reply refused');
        return ctx.reply(text, options);
      },
      stopTrackedDockerSession: async id => {
        stopped.push(id);
        return { success: true };
      },
    })
  );
  await assert.rejects(handleStopCommand(ctx), error => error instanceof AggregateError && error.errors.length === 1 && error.errors[0].message === 'reply refused');
  assert.deepEqual(stopped, ['two']);
});
