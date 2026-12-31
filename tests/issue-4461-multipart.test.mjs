/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryOutcome } from '../src/lib/telegram/delivery.mjs';
import { updateProgress } from '../src/lib/telegram/progress.mjs';
import { protectTelegramClient } from '../src/lib/telegram/messages/telegram-context-safety.mjs';
import { safeEditMessageText, safeSendMessage, splitTelegramMessageText, buildSafeCaptionOptions } from '../src/lib/telegram/messages/telegram-safe-reply.mjs';

const long = 'a'.repeat(3900) + '\n' + 'b'.repeat(1000);
const dns = Object.assign(new Error('dns'), { code: 'ENOTFOUND' });

test('a refused continuation cannot undo a successful edit or replay earlier parts', async () => {
  const calls = [];
  const telegram = protectTelegramClient({
    editMessageText: async () => {
      calls.push('edit');
      return true;
    },
    sendMessage: async (id, text, opts) => {
      calls.push(opts.parse_mode || 'plain');
      throw Object.assign(new Error('400: Bad Request: rejected'), { response: { error_code: 400 } });
    },
  });
  await assert.rejects(safeEditMessageText(telegram, 1, 2, undefined, long), error => deliveryOutcome(error) === 'partial');
  assert.deepEqual(calls, ['edit', 'Markdown', 'plain']);
});

test('a failed continuation cannot authorize replacement of a progress edit', async () => {
  let replies = 0;
  const ctx = {
    chat: { id: 1 },
    message: { message_id: 18 },
    telegram: {
      editMessageText: async () => true,
      sendMessage: async () => {
        throw dns;
      },
    },
    reply: async () => {
      replies++;
    },
  };
  assert.equal(await updateProgress(ctx, { chat: ctx.chat, message_id: 19 }, long), false);
  assert.equal(replies, 0);
});

test('missing chat for an inline edit cannot silently discard overflow', async () => {
  const telegram = { editMessageText: async () => true };
  await assert.rejects(safeEditMessageText(telegram, undefined, undefined, 'inline', long), /chat_id/);
});

test('even a pre-connect failure on part two leaves the multipart send partially delivered', async () => {
  let calls = 0;
  const telegram = {
    sendMessage: async () => {
      if (++calls === 2) throw dns;
      return true;
    },
  };
  await assert.rejects(safeSendMessage(telegram, 1, long), error => deliveryOutcome(error) === 'partial' && error.cause === dns);
  assert.equal(calls, 2);
});

test('a conflicting server error code cannot trigger a plain retry based on prose', async () => {
  let calls = 0;
  const failure = Object.assign(new Error("Bad Request: can't parse entities"), { response: { error_code: 502 } });
  await assert.rejects(
    safeSendMessage(
      {
        sendMessage: async () => {
          calls++;
          throw failure;
        },
      },
      1,
      'hello'
    ),
    failure
  );
  assert.equal(calls, 1);
});

test('hard cuts and caption truncation preserve UTF-16 pairs', () => {
  for (const offset of [4079, 4095]) {
    const text = 'x'.repeat(offset) + '😀' + 'x'.repeat(50);
    const chunks = splitTelegramMessageText(text);
    assert.ok(chunks.every(chunk => Buffer.from(chunk).toString() === chunk));
    assert.equal(chunks.join(''), text);
  }
  const { caption } = buildSafeCaptionOptions({ caption: 'x'.repeat(1022) + '😀more' });
  assert.equal(Buffer.from(caption).toString(), caption);
});

test('chunk limits account for both indented delimiters and the actual fence language', () => {
  const fence = '    ```typescript';
  const parts = splitTelegramMessageText([fence, 'a'.repeat(5000), '    ```'].join('\n'));
  assert.ok(parts.every(chunk => chunk.length <= 4096 && chunk.startsWith(fence) && chunk.endsWith('    ```')));
  assert.equal(parts.join('').match(/a/g).length, 5000);
  assert.throws(() => splitTelegramMessageText('aaa', NaN), RangeError);
});

test('an unchanged first part cannot confirm unseen continuations or replay them', async () => {
  const err = Object.assign(new Error('message is not modified'), { response: { error_code: 400 } });
  const ctx = {
    chat: { id: 1 },
    message: { message_id: 18 },
    telegram: {
      editMessageText: async () => {
        throw err;
      },
      sendMessage: assert.fail,
    },
  };
  assert.equal(await updateProgress(ctx, { chat: ctx.chat, message_id: 19 }, long), false);
});
