// @hive-mind-test-suite default,pr-essential
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Telegraf } from 'telegraf';
import { protocols } from '../src/lib/telegram/state/adapters.mjs';
import { installIntake, openIntake } from '../src/lib/telegram/state/intake.mjs';

const bots = ['bot', 'grammy', 'telegraf', 'node-telegram-bot-api'];
const accounts = ['mtproto', 'gramjs', 'teleproto', 'mtcute', 'tdl'];
test('all registered Telegram transports have explicit contracts', () => {
  assert.deepEqual(Object.keys(protocols).sort(), [...bots, ...accounts].sort());
});
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'transport-'));
  const clock = { time: 100000 };
  const options = { dir, now: () => clock.time, allowed: () => true };
  const store = await openIntake(dir, options);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { store, options, clock };
}
for (const kind of bots)
  test(kind + ' uses the bound Bot API adapter for both capture and replies and refuses transport drift', async t => {
    const { store, options } = await fixture(t);
    const event = { update_id: 3, message: { date: 100, message_id: 44, chat: { id: 5, type: 'private' }, from: { id: 5 }, text: 'private' } };
    const calls = [];
    const adapter = {
      protocol: 'bot',
      kind,
      async bot(method, payload) {
        calls.push(method);
        if (method === 'getUpdates') return [event];
        return { message_id: 99, chat: { id: payload.chat_id } };
      },
    };
    const bot = new Telegraf('fixture');
    bot.botInfo = { id: 3, username: 'fixture' };
    await installIntake(bot, { ...options, adapter, replyPolicy: () => true });
    bot.on('message', ctx => ctx.reply('result'));
    const batch = await bot.telegram.callApi('getUpdates', { timeout: 50 });
    assert.deepEqual(store.events.due(3), batch);
    await bot.handleUpdate(batch[0]);
    await bot.handleUpdate(batch[0]);
    assert.deepEqual(calls, ['getUpdates', 'sendMessage']);
    assert.equal(store.health().events.accepted, 1);
    assert.throws(() => store.transport(3, { ...adapter, kind: kind === 'grammy' ? 'bot' : 'grammy' }), /changed/);
  });
for (const kind of accounts)
  test(kind + ' preserves native identity and verifies interrupted writes before proceeding to the next part', async t => {
    const { store, clock, options } = await fixture(t);
    const td = kind === 'tdl';
    const effects = [];
    const requests = [];
    async function invoke(request) {
      requests.push(request);
      if (requests.length === 1) throw Object.assign(new Error('offline'), { code: 'ENOTFOUND' });
      effects.push(request);
      if (requests.length === 2) {
        if (td) return { _: 'message', chat_id: 7, id: 5, sending_state: { _: 'messageSendingStatePending' } };
        throw Object.assign(new Error('lost response'), { code: 'ECONNRESET' });
      }
      if (td) return { _: 'message', chat_id: 7, id: 18 };
      return { updates: [{ _: 'updateMessageID', random_id: request.params.random_id, id: 18 }] };
    }
    const adapter = { kind, protocol: td ? 'tdlib' : 'mtproto', client: { invoke }, invoke };
    const outbox = store.account(10, adapter);
    const parts = ['one', 'two'].map(text => (td ? { chat_id: 7, input_message_content: { _: 'inputMessageText', text: { text } } } : { peer: { _: 'inputPeerSelf' }, message: text }));
    outbox.enqueue('stable', parts);
    await outbox.recover();
    assert.equal(outbox.status('stable').status, 'ready');
    clock.time += 60000;
    await outbox.recover();
    assert.equal(outbox.status('stable').status, 'verify');
    assert.deepEqual(requests[1], requests[0]);
    if (!td) assert.equal(typeof requests[0].params.random_id, 'bigint');
    const reopened = await openIntake(options.dir, options);
    t.after(() => reopened.close());
    let evidence;
    const resumed = reopened.account(10, adapter, async () => evidence);
    resumed.enqueue('stable', parts);
    clock.time += 60000;
    await resumed.recover();
    assert.equal(effects.length, 1);
    assert.equal(resumed.status('stable', 1).attempts, 0);
    evidence = { status: 'confirmed', messageId: 17 };
    clock.time += 60000;
    await resumed.recover();
    await resumed.recover();
    await resumed.recover();
    assert.equal(effects.length, 2);
    assert.equal(resumed.status('stable').receipt.messageId, 17);
    assert.equal(resumed.status('stable', 1).receipt.messageId, 18);
    assert.equal(reopened.health().events.outbound.length, 0);
  });
