// @hive-mind-test-suite default,pr-essential
import { receiptText } from './helpers/telegram-receipt.mjs';
import { registerAuthCommand } from '../src/lib/telegram/commands/telegram-auth-command.mjs';
import { createHmac, randomBytes } from 'node:crypto';
import { receiptRequest } from '../src/lib/telegram/state/receipt-proof.mjs';
import { trustedArchive } from '../src/lib/telegram/state/archive.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Telegraf, Telegram } from 'telegraf';
import { installIntake, openIntake, intakeHealth } from '../src/lib/telegram/state/intake.mjs';
import { installTelegramCommandRouting } from '../src/lib/telegram/messages/telegram-command-routing.mjs';
import { deliveryContext } from '../src/lib/telegram/delivery.mjs';
import { safeSendDocument } from '../src/lib/telegram/messages/telegram-safe-reply.mjs';
const update = (id, text = 'private') => ({ update_id: id, message: { chat: { id: 42, type: 'private' }, message_id: id, date: 100, from: { id: 42 }, text } });
const poll = (store, call) => store.poll(10, call, [{ timeout: 50 }], batch => store.capture(10, batch));
const hour = 3600000;
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'traffic-'));
  const stores = [];
  t.after(async () => {
    for (const s of stores) s.close();
    await rm(dir, { recursive: true, force: true });
  });
  const state = { dir, time: 100000, writes: [] };
  const options = { dir, now: () => state.time, startedAt: 90, allowed: () => true, webhookSecret: 'fixture' };
  state.open = async (extra = {}) => {
    const store = await openIntake(dir, { ...options, ...extra });
    stores.push(store);
    return store;
  };
  state.store = await state.open();
  state.boot = async (extra = {}) => {
    t.mock.method(Telegram.prototype, 'callApi', async function (method, payload) {
      assert.equal(this.webhookReply, false);
      state.writes.push([method, payload]);
      return method === 'answerCallbackQuery' ? true : { ...receiptText(payload), message_id: payload.message_id || 500, chat: { id: payload.chat_id }, business_connection_id: payload.business_connection_id, message_thread_id: payload.message_thread_id, reply_to_message: { message_id: payload.reply_parameters?.message_id ?? payload.reply_to_message_id } };
    });
    const bot = new Telegraf('fixture');
    bot.botInfo = { id: 10, is_bot: true, username: 'test_bot' };
    state.start = await installIntake(bot, { ...options, ...extra });
    installTelegramCommandRouting(bot, {});
    return bot;
  };
  return state;
}
test('a standby cannot poll until takeover, then a stale owner cannot commit a late batch', async t => {
  const state = await fixture(t);
  const second = await state.open();
  const pending = Promise.withResolvers();
  const delayed = poll(state.store, () => pending.promise);
  let attempts = 0;
  const call = async () => {
    attempts++;
    return [update(7)];
  };
  await assert.rejects(poll(second, call), { code: 'POLL_OWNER' });
  assert.equal(attempts, 0);
  state.time += 80000;
  await poll(second, call);
  pending.resolve([update(35)]);
  await assert.rejects(delayed, { code: 'POLL_OWNER' });
  assert.equal(state.store.health().polls[0].offset, 8);
  assert.deepEqual(state.store.events.due(10), [update(7)]);
});
test('malformed batch rolls back events, edits, commands and cursor before a clean redelivery', async t => {
  const { store } = await fixture(t);
  const batch = [update(2, '/about'), update(4), { update_id: 7, poll: {} }];
  await assert.rejects(
    poll(store, async () => [...batch, { update_id: null }]),
    /Invalid Telegram/
  );
  assert.equal(store.health().events.inbound.length, 0);
  assert.equal(store.health().pending, 0);
  assert.equal(store.health().polls.length, 0);
  await poll(store, async () => batch);
  await poll(store, async (_, options) => {
    assert.equal(options.offset, 8);
    return batch;
  });
  assert.equal(store.health().events.pending, 1);
  assert.equal(store.health().pending, 1);
  assert.equal(store.health().events.inbound.find(i => i.kind === 'other').reason, 'unsupported update');
});
for (const hours of [25, 96])
  test('independent intake keeps acknowledged work through ' + hours + ' hours of consumer downtime', async t => {
    const state = await fixture(t);
    const { store } = state;
    const first = update(1, '/about');
    const next = update(3, '/help');
    await poll(store, async () => [next, first, update(2)]);
    await poll(store, async (_, options) => {
      assert.equal(options.offset, 4);
      return [];
    });
    for (let h = 0; h < hours; h++) {
      state.time += hour;
      await poll(store, async () => []);
    }
    const consumer = await state.open();
    const second = consumer.begin(10, next);
    assert.ok(second.claim());
    second.reply();
    assert.deepEqual(consumer.due(10), [first]);
    assert.equal(consumer.health().events.scopes[0].processed, 3);
    assert.equal(consumer.health().events.scopes[0].unresolved, 2);
    assert.equal(consumer.health().gaps.length, 0);
    assert.ok(consumer.begin(10, first).claim());
    assert.equal(store.begin(10, first), false);
    state.time += hours * hour;
    await poll(store, async () => []);
    assert.match(consumer.health().gaps[0].reason, /retention/);
  });
test('webhook authenticates before capture, fails closed on storage errors and uses a separate confirmed request', async t => {
  const state = await fixture(t);
  const bot = await state.boot({ replyPolicy: () => true });
  const handle = async (event, token = 'fixture') => {
    const response = {
      writableEnded: false,
      statusCode: 200,
      req: { headers: { 'x-telegram-bot-api-secret-token': token } },
      end() {
        this.writableEnded = true;
      },
    };
    await bot.handleUpdate(event, response);
    assert.ok(response.writableEnded);
    return response.statusCode;
  };
  bot.on('message', ctx => ctx.reply('private result'));
  assert.equal(await handle(update(2), 'invalid'), 403);
  assert.equal(state.store.health().events.inbound.length, 0);
  assert.equal(await handle({ update_id: null }), 503);
  assert.equal(await handle(update(2)), 200);
  assert.equal(await handle(update(2)), 200);
  assert.equal(state.writes.length, 1);
  const events = state.store.health().events;
  assert.equal(events.accepted, 1);
  assert.equal(events.pending, 0);
  assert.equal(events.read, 'unknown');
  assert.doesNotMatch(JSON.stringify(events), /fixture|private/);
});
test('noncommand processing distinguishes missing responses, explicit no-reply, progress, edits and duplicate callbacks', async t => {
  const state = await fixture(t);
  const bot = await state.boot({ replyPolicy: () => true });
  bot.on('message', ctx => (ctx.message.message_id === 2 ? ctx.noReply() : deliveryContext.run({ stage: 'progress' }, () => ctx.reply('loading'))));
  bot.on('edited_message', ctx => ctx.noReply());
  bot.on('callback_query', ctx => ctx.answerCbQuery());
  const callback = { update_id: 5, callback_query: { id: '5', from: { id: 42 }, data: 'action', message: update(2).message } };
  for (const event of [update(1), update(2), { update_id: 3, edited_message: update(2).message }, callback, callback]) {
    await bot.handleUpdate(event);
  }
  const events = state.store.health().events;
  assert.equal(state.writes.length, 2);
  assert.equal(events.pending, 1);
  assert.equal(events.accepted, 1);
  assert.equal(events.inbound.find(i => i.state === 'missing').kind, 'message');
  assert.equal(events.inbound.filter(i => i.reason === 'handler declined reply').length, 2);
});
test('sender-bound acknowledgement survives restart, rejects a different sender and bounds reminders', async t => {
  const state = await fixture(t);
  const bot = await state.boot();
  bot.on('message', ctx => ctx.requestAcknowledgement('private'));
  await bot.handleUpdate(update(2, '/confirm'));
  const data = state.writes[0][1].reply_markup.inline_keyboard[0][0].callback_data;
  const consumer = await state.open();
  const callback = (id, sender) => bot.handleUpdate({ update_id: id, callback_query: { id: String(id), from: { id: sender }, data, message: update(500).message } });
  await callback(3, 50);
  assert.equal(consumer.health().events.acknowledgements[0].state, 'waiting');
  const reminders = [];
  for (let i = 0; i < 4; i++) {
    state.time += hour;
    await consumer.acknowledgements.remind(10, async (method, payload) => reminders.push([method, payload]));
  }
  assert.equal(reminders.length, 2);
  assert.equal(consumer.health().events.acknowledgements[0].state, 'escalated');
  await callback(4, 42);
  assert.equal(consumer.health().events.acknowledgements[0].state, 'acknowledged');
  assert.equal(state.writes.length, 3);
  assert.equal(consumer.health().events.read, 'unknown');
});
test('native JSON sends preserve routing, flood waits, lost responses and refusal across restart', async t => {
  const state = await fixture(t);
  const effects = [];
  const payload = { chat_id: 42, business_connection_id: 'private', message_thread_id: 2, reply_parameters: { message_id: 8 }, parse_mode: 'HTML', text: 'private' };
  const send = async (_method, data) => {
    effects.push(data);
    return { ...receiptText(data), message_id: 42, chat: { id: 42 }, message_thread_id: 2, business_connection_id: 'private', reply_to_message: { message_id: 8 } };
  };
  for (const [id, error] of [
    [1, { code: 'EAI_AGAIN' }],
    [2, { response: { error_code: 429, parameters: { retry_after: 60 } } }],
    [3, { response: { error_code: 403 } }],
    [4, { code: 'ECONNRESET' }],
  ]) {
    await assert.rejects(
      state.store.events.send(
        10,
        id,
        async () => {
          if (id === 4) effects.push(payload);
          throw Object.assign(new Error('private'), error);
        },
        'sendMessage',
        payload
      )
    );
  }
  const consumer = await state.open();
  consumer.events.wake(10);
  await consumer.events.recover(10, send);
  assert.deepEqual(effects, [payload, payload]);
  state.time += hour;
  await consumer.events.recover(10, send);
  assert.deepEqual(effects, [payload, payload, payload]);
  const events = consumer.health().events;
  assert.equal(events.accepted, 2);
  assert.deepEqual(events.outbound.map(o => o.status).sort(), ['blocked', 'verify']);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});
test('a trusted archive repairs a multi-day blind interval only after a fresh, authorized check of the original update', async t => {
  const state = await fixture(t);
  const { store } = state;
  const dir = await mkdtemp(join(tmpdir(), 'trusted-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = randomBytes(32);
  const path = join(dir, 'key');
  await writeFile(path, key, { mode: 0o600 });
  const env = { HIVE_MIND_TELEGRAM_ARCHIVE: dir, HIVE_MIND_TELEGRAM_ARCHIVE_KEY_FILE: path, HIVE_MIND_TELEGRAM_ARCHIVE_SCOPES: '10_42_0' };
  assert.throws(() => trustedArchive(env), /consent/);
  const read = trustedArchive({ ...env, HIVE_MIND_TELEGRAM_ARCHIVE_CONSENT: '1' }, () => state.time);
  const recover = () => store.history(10, 'test_bot', read, () => true);
  const first = update(1, '/about');
  await recover();
  assert.deepEqual(store.due(10), []);
  await poll(store, async () => [first]);
  const receipt = store.begin(10, first);
  receipt.claim();
  receipt.reply();
  state.time += 96 * hour;
  await poll(store, async () => []);
  assert.deepEqual(
    store.health().intervals.map(row => ({ ...row })),
    [{ start: 100000, end: state.time, coverage: 'unknown' }]
  );
  const lost = update(4, '/help');
  lost.message.date = 1000;
  const record = { update: lost, current: true, authorized: true, priorEffect: 'absent' };
  async function stage(changes = {}, checked = state.time, signingKey = key) {
    const page = { bot: 10, chat: 42, topic: 0, after: 0, checked, records: [{ ...record, ...changes }] };
    const mac = createHmac('sha256', signingKey).update(JSON.stringify(page)).digest('hex');
    await writeFile(join(dir, '10_42_0_0.json'), JSON.stringify({ page, mac }), { mode: 0o600 });
  }
  await stage({}, state.time, randomBytes(32));
  await assert.rejects(recover(), /Unverified/);
  await stage({}, state.time - hour);
  await assert.rejects(recover(), /review time/);
  for (const fields of [{ date: '1000' }, { date: null }, { message_thread_id: 7 }, { chat: { id: 84 } }]) {
    await stage({ update: { ...lost, message: { ...lost.message, ...fields } } });
    await assert.rejects(read({ bot: 10, chat: 42, topic: 0, after: 0, limit: 100 }), /unsafe|scope/);
  }
  await stage({ priorEffect: 'unknown' });
  await assert.rejects(recover(), /unsafe/);
  await stage({ current: false });
  await assert.rejects(recover(), /unsafe/);
  await stage({ authorized: false });
  await assert.rejects(recover(), /unsafe/);
  assert.deepEqual(store.due(10), []);
  await stage();
  await recover();
  await recover();
  assert.deepEqual(store.due(10), [lost]);
  assert.equal(store.health().polls[0].offset, 0);
  assert.equal(store.health().gaps.length, 1);
});
test('ordered follow-ups and a handler interrupted after its first reply remain independently observable', async t => {
  const state = await fixture(t);
  const { store } = state;
  const event = update(42);
  store.capture(10, [event]);
  const calls = [];
  const call = async (method, payload) => {
    calls.push(payload.text);
    if (calls.length === 1) throw Object.assign(new Error('offline'), { code: 'ENOTFOUND' });
    return { ...receiptText(payload), message_id: calls.length, chat: { id: 42 } };
  };
  const reply = text => store.events.send(10, 42, call, 'sendMessage', { chat_id: 42, text });
  await assert.rejects(
    store.events.handle(
      10,
      event,
      {},
      async () => {
        await assert.rejects(reply('one'));
        await reply('two');
      },
      () => true
    )
  );
  assert.deepEqual(calls, ['one']);
  const after = await state.open();
  after.events.wake(10);
  await after.events.recover(10, call);
  await after.events.recover(10, call);
  assert.deepEqual(calls, ['one', 'one', 'two']);
  assert.equal(after.health().events.accepted, 2);
  assert.equal(after.health().events.inbound[0].reason, 'handler interrupted');
});
test('a sanitized document and album survive removal of the source, preserving byte and part order', async t => {
  const state = await fixture(t);
  const path = join(tmpdir(), 'upload-' + randomBytes(12).toString('hex'));
  await writeFile(path, 'private document', { mode: 0o600 });
  t.after(() => rm(path, { force: true }));
  const payload = {
    chat_id: 42,
    media: [
      { type: 'document', media: { source: path, filename: 'result.txt' } },
      { type: 'document', media: { source: Buffer.from('second') } },
    ],
  };
  const offline = async () => {
    throw Object.assign(new Error('offline'), { code: 'ENETUNREACH' });
  };
  await assert.rejects(state.store.events.send(10, 42, offline, 'sendMediaGroup', payload));
  await rm(path);
  const consumer = await state.open();
  const received = [];
  consumer.events.wake(10);
  await consumer.events.recover(10, async (method, data) => {
    assert.equal(method, 'sendMediaGroup');
    for (const item of data.media) {
      for await (const chunk of item.media.source) received.push(chunk.toString());
    }
    return [
      { message_id: 10, chat: { id: data.chat_id } },
      { message_id: 11, chat: { id: data.chat_id } },
    ];
  });
  assert.deepEqual(received, ['private document', 'second']);
  assert.equal(consumer.health().events.outbound.length, 0);
  assert.equal(consumer.health().events.accepted, 1);
});
test('a refused caption falls back inside the same ordered operation with the original upload', async t => {
  const { store } = await fixture(t);
  const sent = [];
  const call = async (method, payload) => {
    let data = '';
    for await (const bytes of payload.document.source) data += bytes;
    sent.push([method, payload.caption, payload.parse_mode, data]);
    if (sent.length === 1) throw Object.assign(new Error("Bad Request: can't parse entities"), { response: { error_code: 400 } });
    return { message_id: 77, chat: { id: payload.chat_id }, caption: payload.caption };
  };
  const telegram = { sendDocument: (chatId, document, options) => store.events.send(10, 42, call, 'sendDocument', { chat_id: chatId, document, ...options }) };
  const result = await safeSendDocument(telegram, 42, { source: Buffer.from('bytes') }, { caption: '*title*', parse_mode: 'Markdown' });
  assert.equal(result.message_id, 77);
  assert.deepEqual(sent, [
    ['sendDocument', '*title*', 'Markdown', 'bytes'],
    ['sendDocument', 'title', undefined, 'bytes'],
  ]);
  assert.equal(store.health().events.accepted, 1);
  assert.deepEqual(store.health().events.outbound, []);
});
test('the receiver retains only normalized auth actions and dispatch still checks the operator', async t => {
  const state = await fixture(t);
  const receiver = await state.open({ buffered: true });
  const messages = [update(31, '/auth@test_bot --status gh'), update(32, '/auth private-input'), update(33, '/auth --login=codex'), update(34, '/auth@other_bot --login gh'), update(35, '/auth --status gh')];
  messages[0].message.from.first_name = 'private-input';
  messages[2].message.from.id = 65;
  messages[4].message.forward_sender_name = 'private-input';
  receiver.capture(10, messages, 'test_bot');
  const pending = state.store.due(10);
  assert.deepEqual(
    pending.map(row => row.message.text),
    ['/auth@test_bot --status gh', '/auth', '/auth --login codex']
  );
  assert.doesNotMatch(JSON.stringify(pending), /private-input/);
  const bot = await state.boot({ buffered: true });
  const calls = [];
  registerAuthCommand(bot, {
    allowedChats: [42],
    runCommand: async (command, args) => {
      calls.push([command, args]);
      return { code: 0, stdout: 'ok' };
    },
  });
  await Promise.all(pending.map(row => bot.handleUpdate(row)));
  assert.equal(calls.length, 1);
  assert.ok(calls[0][1].includes('status'));
  assert.equal(state.writes.filter(([, p]) => p.text?.includes('Usage: /auth')).length, 1);
  assert.equal(state.writes.filter(([, p]) => p.text?.includes('only available to owners')).length, 1);
  assert.equal(state.store.health().pending, 0);
});
test('a concurrent recovery scan cannot expire a fresh inline auth command before dispatch', async t => {
  const state = await fixture(t);
  const event = update(45, '/auth --status gh');
  state.store.capture(10, [event]);
  assert.deepEqual(state.store.due(10), []);
  assert.ok(state.store.begin(10, event).claim());
});
test('only an independently signed exact receipt can settle a lost message response after restart', async t => {
  const state = await fixture(t);
  const dir = await mkdtemp(join(tmpdir(), 'proof-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = randomBytes(32),
    path = join(dir, 'key');
  await writeFile(path, key, { mode: 0o600 });
  const archive = trustedArchive({ HIVE_MIND_TELEGRAM_ARCHIVE: dir, HIVE_MIND_TELEGRAM_ARCHIVE_CONSENT: '1', HIVE_MIND_TELEGRAM_ARCHIVE_SCOPES: '10_42_0', HIVE_MIND_TELEGRAM_ARCHIVE_KEY_FILE: path }, () => state.time);
  const store = state.store;
  const first = update(11, '/limits'),
    second = update(12, '/version');
  store.capture(10, [first, second]);
  const receipt = store.begin(10, first);
  receipt.claim();
  receipt.beginLookup();
  await receipt.saveResult(null, 'private result');
  const another = store.begin(10, second);
  another.claim();
  another.sendLater('sendMessage', { chat_id: 42, text: 'private reply' }, null);
  let sends = 0;
  const lost = async () => {
    sends++;
    throw Object.assign(new Error('lost'), { code: 'ECONNRESET' });
  };
  await store.deliver(10, lost);
  await assert.rejects(
    store.events.send(10, 13, lost, 'sendMediaGroup', {
      chat_id: 42,
      media: [
        { type: 'photo', media: 'a' },
        { type: 'photo', media: 'b' },
      ],
    })
  );
  const recovered = await state.open({ readReceipt: archive.receipt });
  const requests = recovered.unverified(10);
  assert.equal(requests.length, 3);
  const privateQueries = recovered.pendingReview(10);
  assert.deepEqual(
    privateQueries.map(q => q.key),
    requests.map(q => q.key)
  );
  assert.ok(privateQueries.every(q => q.intent && q.bot === 10 && q.chat === 42));
  assert.deepEqual(intakeHealth(state.dir, { receipts: true }).unverified, requests);
  assert.doesNotMatch(JSON.stringify(requests), /private|chat_id/);
  const stage = async (overrides = {}, signer = key) =>
    Promise.all(
      requests.map(async ({ key: operation, method }, index) => {
        const page = { key: operation, bot: 10, chat: 42, topic: 0, method, checked: state.time, messages: method === 'sendMediaGroup' ? [17, 18] : [100 + index], ...overrides };
        const mac = createHmac('sha256', signer).update(JSON.stringify(page)).digest('hex');
        await writeFile(join(dir, 'receipt-' + operation + '.json'), JSON.stringify({ page, mac }), { mode: 0o600 });
      })
    );
  async function tick() {
    state.time += 60000;
    await recovered.deliver(10, lost);
    await recovered.events.recover(10, lost);
  }
  await tick();
  for (const overrides of [{ chat: 99 }, { topic: 1 }, { key: 'other' }, { messages: [] }, { messages: [7, 7] }, { messages: [0] }, { checked: 1 }, { bot: 9 }, { method: 'sendPhoto' }]) {
    state.time += 600000;
    await stage(overrides);
    await tick();
    assert.equal(recovered.unverified(10).length, 3);
  }
  state.time += 600000;
  await stage({}, randomBytes(32));
  await tick();
  assert.equal(recovered.unverified(10).length, 3);
  state.time += 600000;
  await stage();
  await recovered.deliver(10, lost);
  await recovered.events.recover(10, lost);
  assert.equal(sends, 2);
  assert.equal(recovered.begin(10, first), false);
  assert.deepEqual(recovered.unverified(10), []);
  assert.equal(recovered.health().uncertain, 0);
  assert.deepEqual(recovered.health().results, []);
  assert.equal(recovered.health().events.outbound.length, 0);
  assert.ok(recovered.health().recent.every(r => r.delivery === 'delivered'));
});
test('a provisional, misrouted or duplicate message ID cannot confirm a required response', async t => {
  const { store } = await fixture(t);
  const send = (id, reply) => store.events.send(10, id, async () => reply, 'sendMessage', { chat_id: 42, message_thread_id: 2, text: 'reply' });
  await assert.rejects(send(1, { message_id: 0 }));
  await assert.rejects(send(2, { message_id: 10, chat: { id: 42 }, message_thread_id: 3 }));
  await assert.rejects(
    store.events.send(10, 3, async () => [{ message_id: 1 }, { message_id: 1 }], 'sendMediaGroup', {
      chat_id: 42,
      media: [
        { type: 'photo', media: 'a' },
        { type: 'photo', media: 'b' },
      ],
    })
  );
  assert.equal(store.health().events.accepted, 0);
  assert.equal(store.health().events.outbound[0].total, 3);
});
test('a second command reply cannot erase or overtake an unconfirmed first part across restart', async t => {
  const state = await fixture(t);
  const effects = [];
  const bot = await state.boot({
    adapter: {
      protocol: 'bot',
      kind: 'telegraf',
      bot: async (method, payload) => {
        effects.push(payload.text);
        if (payload.text === 'first') throw Object.assign(new Error('lost response'), { code: 'ECONNRESET' });
        return { ...receiptText(payload), message_id: 2, chat: { id: payload.chat_id } };
      },
    },
  });
  let handlers = 0;
  bot.on('message', async ctx => {
    handlers++;
    await ctx.reply('first').catch(() => {});
    await ctx.reply('second').catch(() => {});
  });
  const command = update(40, '/about');
  await bot.handleUpdate(command);
  assert.deepEqual(effects, ['first']);
  assert.equal(state.store.health().recent[0].delivery, 'uncertain');
  const [probe] = state.store.unverified(10);
  assert.ok(probe);
  let evidence;
  const reopened = await state.open({ readReceipt: async query => (query.key === probe.key ? evidence : undefined) });
  const send = async (method, payload) => {
    effects.push(payload.text);
    return { ...receiptText(payload), message_id: 2, chat: { id: payload.chat_id } };
  };
  const drain = async () => {
    state.time += hour;
    await reopened.events.recover(10, send);
  };
  await drain();
  assert.deepEqual(effects, ['first']);
  evidence = [1];
  await drain();
  assert.equal(reopened.health().recent[0].delivery, 'pending');
  await drain();
  await bot.handleUpdate(command);
  assert.deepEqual(effects, ['first', 'second']);
  assert.equal(handlers, 1);
  assert.equal(reopened.health().recent[0].delivery, 'delivered');
  assert.equal(reopened.health().events.accepted, 2);
});
test('a side notification cannot settle a command and a refused parse mode keeps its original position', async t => {
  const state = await fixture(t);
  const calls = [];
  const bot = await state.boot({
    adapter: {
      protocol: 'bot',
      kind: 'telegraf',
      bot: async (method, payload) => {
        calls.push([payload.chat_id, payload.text]);
        if (payload.parse_mode) throw Object.assign(new Error('Bad Request'), { response: { error_code: 400, description: 'Bad Request' } });
        return { ...receiptText(payload), message_id: calls.length, chat: { id: payload.chat_id } };
      },
    },
  });
  bot.on('message', async ctx => {
    await ctx.telegram.sendMessage(43, 'side');
    assert.equal(state.store.health().recent[0].state, 'claimed');
    await ctx.reply('*first*', { parse_mode: 'Markdown' });
    await ctx.reply('second');
  });
  await bot.handleUpdate(update(41, '/about'));
  assert.deepEqual(calls, [
    [43, 'side'],
    [42, '*first*'],
    [42, 'first'],
    [42, 'second'],
  ]);
  assert.equal(state.store.health().recent[0].delivery, 'delivered');
  assert.equal(state.store.health().events.accepted, 2);
});
test('a blocked notification to another chat cannot block the required reply or satisfy an unrelated event', async t => {
  const state = await fixture(t);
  const calls = [];
  const bot = await state.boot({
    replyPolicy: () => true,
    adapter: {
      protocol: 'bot',
      kind: 'telegraf',
      bot: async (method, payload) => {
        calls.push(payload.text);
        if (payload.text === 'blocked') throw Object.assign(new Error('forbidden'), { response: { error_code: 403 } });
        return { ...receiptText(payload), message_id: calls.length, chat: { id: payload.chat_id } };
      },
    },
  });
  bot.on('message', async ctx => {
    if (ctx.message.message_id === 43) return ctx.telegram.sendMessage(43, 'unrelated');
    await ctx.telegram.sendMessage(43, 'blocked').catch(() => {});
    await ctx.reply('required').catch(() => {});
  });
  await bot.handleUpdate(update(42, '/about'));
  await bot.handleUpdate(update(43));
  assert.deepEqual(calls, ['blocked', 'required', 'unrelated']);
  assert.equal(state.store.health().recent[0].delivery, 'delivered');
  assert.equal(state.store.health().events.pending, 1);
  assert.equal(state.store.health().events.outbound[0].status, 'blocked');
});

test('claiming a command does not establish completion or move the processed cursor', async t => {
  const { store } = await fixture(t);
  const event = update(5, '/about');
  store.capture(10, [event]);
  const receipt = store.begin(10, event);
  receipt.claim();
  assert.equal(store.health().lastProcessed, null);
  assert.equal(store.health().events.scopes[0].processed, null);
  receipt.noReply();
  assert.equal(store.health().lastProcessed, 5);
  assert.equal(store.health().events.scopes[0].unresolved, 0);
});

test('explicit replies in another topic or to a different message cannot clear an outstanding response', async t => {
  const { store } = await fixture(t);
  let sent = 0;
  const call = async (_, payload) => ({ ...receiptText(payload), message_id: ++sent, chat: { id: 42 }, message_thread_id: payload.message_thread_id, reply_to_message: { message_id: payload.reply_to_message_id ?? payload.reply_parameters?.message_id } });
  for (const [id, options] of [
    [1, { message_thread_id: 999 }],
    [2, { reply_parameters: { message_id: 500 } }],
    [3, { reply_to_message_id: 998 }],
  ]) {
    const event = update(id);
    store.capture(10, [event]);
    await store.events.handle(
      10,
      event,
      {},
      () => store.events.send(10, id, call, 'sendMessage', { chat_id: 42, text: 'side', ...options }),
      () => true
    );
  }
  assert.equal(sent, 3);
  assert.equal(store.health().events.pending, 3);
});

test('only an answer to the captured callback or a response in the captured topic satisfies the obligation', async t => {
  const state = await fixture(t);
  const { store } = state;
  const event = update(1);
  event.message.message_thread_id = 12;
  const cb = { update_id: 2, callback_query: { id: 'A', message: event.message } };
  store.capture(10, [event, cb]);
  const call = async () => ({ message_id: 55, chat: { id: 42 }, message_thread_id: 99 });
  await store.events.handle(
    10,
    event,
    {},
    () => store.events.send(10, 1, call, 'sendMessage', { chat_id: 42, text: 'other' }).catch(() => {}),
    () => true
  );
  await store.events.handle(10, cb, {}, () => store.events.send(10, 2, async () => true, 'answerCallbackQuery', { callback_query_id: 'B' }));
  assert.equal(store.health().events.pending, 2);
  const reopened = await state.open();
  await reopened.events.send(10, 2, async () => true, 'answerCallbackQuery', { callback_query_id: 'A' });
  assert.equal(reopened.health().events.pending, 1);
  await reopened.events.send(10, 1, async () => ({ text: 'right', message_id: 56, chat: { id: 42 }, message_thread_id: 12 }), 'sendMessage', { chat_id: 42, message_thread_id: 12, text: 'right' });
  assert.equal(reopened.health().events.pending, 0);
});

test('first archive page starts before handled maxima and discovers allowlisted archive-only topics', async t => {
  const state = await fixture(t);
  const { store } = state;
  for (const i of [1, 3]) {
    const event = update(i);
    store.capture(10, [event]);
    await store.events.handle(10, event, {}, async () => {});
    state.time += 1000;
  }
  const remote = update(4);
  remote.message.chat.id = 43;
  const read = async ({ chat, after }) => (after === 0 ? [chat === 42 ? update(2) : remote] : []);
  read.scopes = () => [{ chat: 43, topic: 0 }];
  state.time += 25 * hour;
  const consumer = await state.open();
  await consumer.history(10, 'test_bot', read, () => true);
  assert.deepEqual(
    consumer.events.due(10).map(e => e.update_id),
    [2, 4]
  );
});

test('message receipts require route evidence while copyMessage accepts its documented ID-only response', async t => {
  const { store } = await fixture(t);
  const payload = { chat_id: 42, message_thread_id: 12, business_connection_id: 'b', reply_parameters: { message_id: 50 } };
  const good = { message_id: 55, chat: { id: 42 }, message_thread_id: 12, business_connection_id: 'b', reply_to_message: { message_id: 50 } };
  for (const field of ['chat', 'message_thread_id', 'business_connection_id', 'reply_to_message']) {
    await assert.rejects(store.events.send(10, null, async () => ({ ...good, [field]: undefined }), 'sendMessage', payload));
  }
  await store.events.send(10, null, async () => good, 'sendMessage', payload);
  await store.events.send(10, null, async () => ({ message_id: 5 }), 'copyMessage', payload);
  assert.equal(store.health().events.outbound[0].total, 4);
});

test('a late earlier archive page is reconciled without replaying newer handled messages', async t => {
  const { store } = await fixture(t);
  store.capture(10, [update(1)]);
  let late = false;
  const read = async ({ after }) => (after ? [] : late ? [update(2), update(3)] : [update(3)]);
  const scan = () => store.history(10, 'test_bot', read, () => true);
  await scan();
  await store.events.handle(10, update(3), {}, async () => {});
  late = true;
  await scan();
  await scan();
  assert.deepEqual(
    store.events.due(10).map(e => e.update_id),
    [1, 2]
  );
});

test('private archive producer publishes only freshly reviewed scoped history and unambiguous independent receipts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'trusted-writer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'key');
  await writeFile(path, randomBytes(32), { mode: 0o600 });
  const archive = trustedArchive({ HIVE_MIND_TELEGRAM_ARCHIVE: dir, HIVE_MIND_TELEGRAM_ARCHIVE_CONSENT: '1', HIVE_MIND_TELEGRAM_ARCHIVE_SCOPES: '10_42_0', HIVE_MIND_TELEGRAM_ARCHIVE_KEY_FILE: path }, () => 100000);
  const scope = { bot: 10, chat: 42, topic: 0 };
  const query = { ...scope, after: 0, limit: 100 };
  const message = update(7, '/queue');
  const review = async () => ({ authorized: true, current: true, priorEffect: 'absent' });
  await assert.rejects(
    archive.publishHistory(query, [message], async () => ({ authorized: true, current: true })),
    /unsafe/
  );
  await assert.rejects(archive.publishHistory({ ...query, chat: 43 }, [message], review), /scope/);
  await archive.publishHistory(query, [message], review);
  assert.deepEqual(await archive(query), [message]);
  const entry = { service: 'telegram', owner: 10, operation: 7, part: 0, intent: { chat_id: 42, text: 'reply' } };
  const request = { ...entry, ...receiptRequest(entry) };
  const proof = { key: request.key, unique: true, messages: [{ text: 'reply', message_id: 29, chat: { id: 42 }, from: { id: 10, is_bot: true } }] };
  await assert.rejects(
    archive.publishReceipt(request, async () => ({ ...proof, unique: false })),
    /receipt/
  );
  await assert.rejects(
    archive.publishReceipt(request, async () => ({ ...proof, key: 'b'.repeat(64) })),
    /receipt/
  );
  await assert.rejects(
    archive.publishReceipt(request, async () => ({ ...proof, messages: [{ ...proof.messages[0], message_thread_id: 5 }] })),
    /receipt/
  );
  await archive.publishReceipt(request, async () => proof);
  assert.deepEqual(await archive.receipt(request), [29]);
});

test('restored queue requires its original topic, chat and reply target before rebinding', async t => {
  const state = await fixture(t);
  const request = update(27, '/codex example');
  request.message.message_thread_id = 12;
  state.store.capture(10, [request]);
  const receipt = state.store.begin(10, request);
  receipt.claim();
  receipt.queue('job');
  const restart = await state.open();
  const task = { messageId: 98, chatId: 42, messageThreadId: 12, replyToMessageId: 27 };
  for (const changed of [{ chatId: 40 }, { messageThreadId: 0 }, { replyToMessageId: 98 }]) assert.throws(() => restart.restore(10, 'job', { ...task, ...changed }), /route/);
  assert.equal(restart.restore(10, 'job', task).route.msg, 27);
});

test('archive rescans cannot reauthorize a completed or edited message after receipt pruning', async t => {
  const state = await fixture(t);
  const { store } = state;
  const command = update(1, '/about');
  const original = update(3, '/help');
  store.capture(10, [command, update(4), { update_id: 5, edited_message: { ...original.message, text: 'removed', edit_date: 100 } }]);
  const receipt = store.begin(10, command);
  assert.ok(receipt.claim());
  receipt.noReply();
  for (const event of store.events.due(10)) await store.events.handle(10, event, {}, async () => {});
  state.time += 8 * 24 * hour;
  assert.deepEqual(store.due(10), []);
  assert.deepEqual(store.events.due(10), []);
  assert.equal(store.health().recent.length, 0);
  const reopened = await state.open();
  const unseen = update(2, '/help');
  await reopened.history(
    10,
    'test_bot',
    async () => [command, unseen, original, update(4)],
    () => true
  );
  assert.deepEqual(reopened.due(10), [unseen]);
  assert.deepEqual(reopened.events.due(10), []);
});

test('a verified progress card owns its final edit through a contradictory acknowledgement and restart', async t => {
  const { beginProgress, updateProgress } = await import('../src/lib/telegram/progress.mjs');
  const state = await fixture(t);
  const bot = await state.boot();
  const request = update(71, '/task example/repo');
  request.message.message_thread_id = 12;
  request.message.business_connection_id = 'business';
  const card = { chat: request.message.chat, message_id: 81, message_thread_id: 12, business_connection_id: 'business', reply_to_message: request.message };
  const writes = [];
  Telegram.prototype.callApi = async (method, payload) => {
    writes.push([method, payload]);
    return method === 'sendMessage' ? { ...card, text: payload.text } : { ...card, text: payload.text, message_thread_id: 99 };
  };
  bot.use(async ctx => {
    const receipt = await beginProgress(ctx, 'working');
    assert.equal(receipt.message_id, 81);
    assert.equal(await updateProgress(ctx, receipt, 'finished'), false);
  });
  await bot.handleUpdate(request);
  assert.equal(writes.length, 2);
  assert.equal(writes[1][0], 'editMessageText');
  const restarted = await state.open();
  assert.equal(restarted.health().outgoing, 1);
  assert.equal(writes[1][1].business_connection_id, 'business');
  state.time += 180000;
  const retries = [];
  await restarted.deliver(10, (method, payload) => {
    retries.push([method, payload]);
    return { ...card, text: payload.text, reply_to_message: { message_id: 72 } };
  });
  assert.equal(restarted.health().outgoing, 1);
  state.time += 180000;
  await restarted.deliver(10, (method, payload) => {
    retries.push([method, payload]);
    return { ...card, text: payload.text };
  });
  assert.deepEqual(retries, JSON.parse(JSON.stringify([writes[1], writes[1]])));
  assert.equal(restarted.health().outgoing, 0);
  assert.equal(restarted.health().recent[0].delivery, 'delivered');
});

for (const [host, repo, path] of [
  ['github.com', 'team/project', 'issues'],
  ['gitlab.com', 'org/team/project', '-/issues'],
  ['bitbucket.org', 'team/project', 'issues'],
]) {
  test(host + ' reconciles a lost task issue response once after restart without replaying the command', async t => {
    const state = await fixture(t);
    const url = 'https://' + host + '/' + repo;
    const request = update(72, '/task ' + url + '\nRestore connection');
    state.store.capture(10, [request]);
    const intake = state.store.begin(10, request);
    assert.ok(intake.claim());
    let accepted;
    let creates = 0;
    await intake.createIssue({ repository: { url }, title: 'Restore connection', body: 'Restore connection' }, async input => {
      creates++;
      accepted = { ...input, number: 17, url: url + '/' + path + '/17' };
      throw Object.assign(new Error('connection lost after dispatch'), { code: 'ECONNRESET' });
    });
    assert.equal(creates, 1);
    assert.match(accepted.body, /<!-- hive-mind:task-issue:[a-f0-9-]+ -->/);
    assert.doesNotMatch(accepted.body, /telegram|chat_id|update_id/);
    let page = [{ ...accepted, url: 'https://github.com/other/repo/issues/17' }];
    const options = { issueProvider: () => ({ listIssues: async () => page }) };
    const first = await state.open(options);
    const second = await state.open(options);
    const delivered = [];
    const send = async (method, payload) => {
      delivered.push([method, payload]);
      return { ...receiptText(payload), chat: request.message.chat, message_id: 90, reply_to_message: request.message };
    };
    state.time += 180000;
    assert.deepEqual(first.due(10), []);
    await first.deliver(10, send);
    assert.equal(delivered.length, 0);
    page = [accepted, { ...accepted, number: 18, url: url + '/' + path + '/18' }];
    state.time += 180000;
    await second.deliver(10, send);
    assert.equal(delivered.length, 0);
    page = [accepted];
    state.time += 180000;
    await Promise.all([first.deliver(10, send), second.deliver(10, send)]);
    assert.equal(creates, 1);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0][0], 'sendMessage');
    assert.ok(delivered[0][1].text.includes(accepted.url));
    assert.equal(delivered[0][1].reply_to_message_id, 72);
    assert.equal(second.health().recent[0].delivery, 'delivered');
  });
  test(host + ' keeps a lost task issue result uncertain after permanent verification denial', async t => {
    const state = await fixture(t);
    const url = 'https://' + host + '/' + repo;
    const request = update(72, '/task ' + url + '\nRestore connection');
    state.store.capture(10, [request]);
    const intake = state.store.begin(10, request);
    assert.ok(intake.claim());
    let creates = 0,
      probes = 0;
    await intake.createIssue({ repository: { url }, title: 'Restore connection', body: 'Restore connection' }, async () => {
      creates++;
      throw Object.assign(new Error('lost after dispatch'), { code: 'ECONNRESET' });
    });
    const options = {
      issueProvider: () => ({
        listIssues() {
          probes++;
          throw Object.assign(new Error('denied'), { response: { status: 403 } });
        },
      }),
    };
    const replies = [];
    for (let i = 0; i < 2; i++) {
      const reader = await state.open(options);
      state.time += 180000;
      await reader.deliver(10, async (method, payload) => {
        replies.push(payload.text);
        return { ...receiptText(payload), chat: request.message.chat, message_id: 90, reply_to_message: request.message };
      });
      assert.deepEqual(reader.due(10), []);
    }
    assert.equal(creates, 1);
    assert.equal(probes, 1);
    assert.equal(replies.length, 1);
    assert.match(replies[0], /could not verify.*permission.*may already exist/i);
  });
}

test('the authorized task handler commits the created issue and edits its verified progress card once', async t => {
  const { registerTaskCommands } = await import('../src/lib/telegram/commands/telegram-task-command.mjs');
  const state = await fixture(t);
  const bot = await state.boot();
  const request = update(73, '/task https://github.com/team/project\nRestore connection');
  const calls = [];
  const { handleTaskCommand } = registerTaskCommands(
    { command() {} },
    {
      taskEnabled: true,
      addBreadcrumb: async () => {},
      isOldMessage: () => false,
      isGroupChat: () => true,
      isTopicAuthorized: () => true,
      isChatStopped: () => false,
      createTaskIssue: async input => {
        calls.push(input);
        return { number: 17, url: 'https://github.com/team/project/issues/17' };
      },
    }
  );
  bot.use(handleTaskCommand);
  Telegram.prototype.callApi.mock.mockImplementation(async (method, payload) => {
    state.writes.push([method, payload]);
    return { ...receiptText(payload), chat: request.message.chat, message_id: 81, reply_to_message: request.message };
  });
  await bot.handleUpdate(request);
  await bot.handleUpdate(request);
  assert.equal(calls.length, 1);
  assert.match(calls[0].body, /hive-mind:task-issue:/);
  assert.deepEqual(
    state.writes.map(([method]) => method),
    ['sendMessage', 'editMessageText']
  );
  assert.equal(state.writes[1][1].message_id, 81);
  assert.match(state.writes[1][1].text, /issues\/17/);
  assert.equal(state.store.health().recent[0].delivery, 'delivered');
});

test('proved pre-connect failure re-enters authorization with the same issue marker and no automatic background creation', async t => {
  const state = await fixture(t);
  const request = update(74, '/task https://github.com/team/project\nReconnect');
  const input = { repository: { url: 'https://github.com/team/project' }, title: 'Reconnect', body: 'Reconnect' };
  const writes = [];
  const create = async intent => {
    writes.push(intent.body);
    if (writes.length === 1) throw Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' });
    return { number: 17, url: 'https://github.com/team/project/issues/17' };
  };
  state.store.capture(10, [request]);
  const original = state.store.begin(10, request);
  assert.ok(original.claim());
  await original.createIssue(input, create);
  assert.deepEqual(state.store.due(10), []);
  const restarted = await state.open();
  state.time += 300000;
  await restarted.deliver(10, () => assert.fail('no premature reply'));
  assert.equal(writes.length, 1);
  const [pending] = restarted.due(10);
  const retry = restarted.begin(10, pending);
  await retry.createIssue(input, create);
  assert.equal(writes.length, 1);
  assert.ok(retry.claim());
  await retry.createIssue(input, create);
  assert.equal(writes.length, 2);
  assert.equal(writes[1], writes[0]);
  assert.deepEqual(restarted.due(10), []);
});

test('a matching token and sender from another topic or business cannot acknowledge a card after restart', async t => {
  const state = await fixture(t);
  const bot = await state.boot();
  bot.on('message', ctx => ctx.requestAcknowledgement('private'));
  const request = update(80, '/confirm');
  const route = { message_thread_id: 3, business_connection_id: 'branch' };
  Object.assign(request.message, route);
  await bot.handleUpdate(request);
  const payload = state.writes[0][1];
  const data = payload.reply_markup.inline_keyboard[0][0].callback_data;
  const consumer = await state.open();
  const acknowledge = message => consumer.acknowledgements.receive({ botInfo: bot.botInfo, callbackQuery: { from: { id: 42 }, data, message }, answerCbQuery: async () => {} });
  const card = { ...update(500).message, ...route };
  for (const changed of [{ message_thread_id: 2 }, { business_connection_id: 'another' }, { message_id: 501 }]) {
    await acknowledge({ ...card, ...changed });
    assert.equal(consumer.health().events.acknowledgements[0].state, 'waiting');
  }
  assert.equal(payload.business_connection_id, 'branch');
  state.time += hour;
  const reminders = [];
  await consumer.acknowledgements.remind(10, async (method, fields) => reminders.push(fields));
  assert.equal(reminders[0].business_connection_id, 'branch');
  await acknowledge(card);
  assert.equal(consumer.health().events.acknowledgements[0].state, 'acknowledged');
});

test('business commands with equal chat and message IDs survive independent edits and restart', async t => {
  const state = await fixture(t);
  const commands = [undefined, 'one', 'two'].map((connection, i) => {
    const event = update(21 + i, '/limits');
    event.message.message_id = 7;
    if (connection) event.message.business_connection_id = connection;
    return event;
  });
  assert.deepEqual(state.store.capture(10, commands), [21, 22, 23]);
  const reopened = await state.open();
  reopened.capture(10, [{ update_id: 24, edited_message: { ...commands[1].message, edit_date: 101, text: 'removed' } }]);
  assert.equal(reopened.begin(10, commands[1]), false);
  assert.ok(reopened.begin(10, commands[0]).claim());
  assert.ok(reopened.begin(10, commands[2]).claim());
});

test('Telegraf replies inherit only the originating business route for normalized message updates', async t => {
  const state = await fixture(t);
  const bot = await state.boot();
  bot.on('message', async ctx => {
    await ctx.reply('message');
    await ctx.telegram.sendMessage(99, 'separate');
    await ctx.reply('explicit', { business_connection_id: 'other' });
  });
  for (const event of [update(31), update(32, '/limits')]) {
    event.message.business_connection_id = 'one';
    await bot.handleUpdate(event);
  }
  assert.deepEqual(
    state.writes.map(([, payload]) => payload.business_connection_id),
    ['one', undefined, 'other', 'one', undefined, 'other']
  );
});

test('business edits cannot suppress archive recovery for a different connection', async t => {
  const { store } = await fixture(t);
  const event = update(1);
  event.message.business_connection_id = 'one';
  store.capture(10, [event, { update_id: 2, edited_message: { ...event.message, edit_date: 100 } }]);
  const missing = update(3, '/limits');
  missing.message.message_id = 1;
  await store.history(
    10,
    'test_bot',
    async () => [missing],
    () => true
  );
  assert.ok(store.begin(10, missing).claim());
  await assert.rejects(
    store.history(
      10,
      'test_bot',
      async () => [{ ...missing, update_id: 1 }],
      () => true
    ),
    /identity changed/
  );
});

test('opening an old receipt journal migrates the connection once without replaying edits', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const state = await fixture(t);
  const db = new DatabaseSync(join(state.dir, 'telegram-intake.sqlite'));
  try {
    db.exec(`DROP INDEX original;
 DROP TRIGGER retire_command;
 DROP TRIGGER retire_edit;
 DROP TABLE edits;
 CREATE TABLE edits(bot INTEGER,chat INTEGER,msg INTEGER,received INTEGER,PRIMARY KEY(bot,chat,msg));
 ALTER TABLE receipts DROP COLUMN connection;
 CREATE UNIQUE INDEX original ON receipts(bot,chat,msg,revision);
 INSERT INTO edits VALUES(10,42,8,100000);
 INSERT INTO receipts(bot,id,chat,msg,revision,state) VALUES(10,42,42,7,0,'handled');
 INSERT INTO telegram_routes VALUES(10,42,NULL,'one');`);
  } finally {
    db.close();
  }
  const store = await state.open();
  const duplicate = update(43, '/limits');
  duplicate.message.business_connection_id = 'one';
  duplicate.message.message_id = 7;
  assert.deepEqual(store.capture(10, [duplicate, update(7, '/limits'), update(8, '/limits')]), [7, 8]);
  const second = await state.open();
  assert.ok(second.begin(10, update(7, '/limits')).claim());
  assert.equal(second.begin(10, update(8, '/limits')), false);
});

test('paced replies for one chat cannot monopolize the shared Bot API slots', { timeout: 5000 }, async t => {
  const { store } = await fixture(t);
  const gate = Promise.withResolvers();
  const sent = [];
  const send = async (_, payload) => {
    sent.push(payload.chat_id);
    if (payload.chat_id === 42) await gate.promise;
    return { ...receiptText(payload), message_id: Number(payload.text), chat: { id: payload.chat_id } };
  };
  const post = (chat, n) => store.events.send(10, null, send, 'sendMessage', { chat_id: chat, text: String(n) });
  const pending = Array.from({ length: 8 }, (_, i) => post(42, i + 1));
  pending.push(post(43, 9));
  await new Promise(resolve => setImmediate(resolve));
  const before = [...sent];
  gate.resolve();
  await Promise.all(pending);
  assert.ok(before.includes(43));
  assert.ok(before.length <= 6);
  assert.equal(sent.length, 9);
});

test('malformed media groups cannot start delivery or generate independent receipt requests', async t => {
  const { store } = await fixture(t);
  const send = t.mock.fn(async () => [{ message_id: 1, chat: { id: 42 } }]);
  for (const media of [undefined, { length: 2 }, [], [{ type: 'photo', media: 'a' }], Array(11).fill({ type: 'photo', media: 'b' })]) {
    const payload = { chat_id: 42, media };
    const intent = { method: 'sendMediaGroup', payload };
    assert.equal(receiptRequest({ service: 'bot-api', owner: 10, operation: 42, part: 0, intent }), undefined);
    await assert.rejects(store.events.send(10, 42, send, intent.method, payload), /media group/);
  }
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(store.health().events.outbound, []);
});

test('Telegram caption receipts require the requested content for each album position', async () => {
  const { matchesMessage } = await import('../src/lib/telegram/state/receipt-proof.mjs');
  const message = { chat: { id: 42 }, message_id: 19, caption: 'new' };
  const payload = { chat_id: 42, caption: 'new' };
  assert.equal(matchesMessage(message, payload), true);
  for (const caption of ['old', 'ne', undefined]) assert.equal(matchesMessage({ ...message, caption }, payload), false);
  const album = { chat_id: 42, media: [{ caption: 'old' }, { caption: '*new*', parse_mode: 'Markdown' }] };
  const rendered = { ...message, caption_entities: [{ type: 'bold', offset: 0, length: 3 }] };
  assert.equal(matchesMessage(rendered, album, false, 'sendMediaGroup', null, { index: 0 }), false);
  assert.equal(matchesMessage(message, album, false, 'sendMediaGroup', null, { index: 1 }), false);
  assert.equal(matchesMessage(rendered, album, false, 'sendMediaGroup', null, { index: 1 }), true);
});

test('stale direct reply cannot bind a recipient acknowledgement or trigger reminders', async t => {
  const state = await fixture(t);
  await state.store.acknowledgements.request(
    {
      ...update(2),
      chat: { id: 42 },
      from: { id: 42 },
      botInfo: { id: 10 },
      reply: async () => ({ ...update(500, 'old').message, from: { id: 10, is_bot: true }, reply_to_message: { message_id: 2 } }),
    },
    'new'
  );
  state.time += hour;
  const consumer = await state.open();
  await consumer.acknowledgements.remind(10, async () => state.writes.push('reminder'));
  assert.deepEqual(state.writes, []);
  assert.equal(consumer.health().events.acknowledgements[0].state, 'sending');
});

for (const contradiction of [{ title: 'Wrong task' }, { body: 'Restore connection' }]) {
  test('a task issue acknowledgement with a different ' + Object.keys(contradiction)[0] + ' needs an independent marker match', async t => {
    const state = await fixture(t);
    const url = 'https://github.com/team/project';
    const request = update(76, '/task ' + url + '\nRestore connection');
    state.store.capture(10, [request]);
    const intake = state.store.begin(10, request);
    assert.ok(intake.claim());
    let accepted;
    await intake.createIssue({ repository: { url }, title: 'Restore connection', body: 'Restore connection' }, async input => {
      accepted = { ...input, number: 17, url: url + '/issues/17' };
      return { ...accepted, ...contradiction };
    });
    const replies = [];
    const send = async (_, payload) => {
      replies.push(payload.text);
      return { ...receiptText(payload), chat: request.message.chat, message_id: 90, reply_to_message: request.message };
    };
    await state.store.deliver(10, send);
    assert.equal(replies.length, 0);
    state.time += 300000;
    const recovered = await state.open({ issueProvider: () => ({ listIssues: async () => [accepted] }) });
    await recovered.deliver(10, send);
    assert.equal(replies.length, 1);
    assert.ok(replies[0].includes(accepted.url));
  });
}

test('a 409 preserves the durable cursor for the next poll and launch resolution during shutdown cannot announce readiness', async t => {
  const { launchBotWithRetry } = await import('../src/lib/telegram/bot-launcher.mjs');
  const { store } = await fixture(t);
  await poll(store, async () => [update(4)]);
  const conflict = Object.assign(new Error('Conflict'), { code: 409, response: { error_code: 409 } });
  await assert.rejects(
    poll(store, async () => {
      throw conflict;
    })
  );
  assert.equal(store.health().polls[0].offset, 5);
  await poll(store, async (_, params) => {
    assert.equal(params.offset, 5);
    return [update(5)];
  });
  assert.equal(store.health().polls[0].offset, 6);
  assert.deepEqual(store.events.due(10), [update(4), update(5)]);
  const output = [];
  t.mock.method(console, 'log', (...args) => output.push(args.join(' ')));
  let attempts = 0;
  const abort = new AbortController();
  await launchBotWithRetry(
    {
      telegram: { deleteWebhook: async options => assert.equal(options.drop_pending_updates, false) },
      launch: async () => {
        if (++attempts === 1) throw conflict;
        abort.abort();
      },
    },
    { dropPendingUpdates: false },
    { signal: abort.signal, baseDelayMs: 1, onLaunch: () => output.push('started') }
  );
  assert.equal(attempts, 2);
  assert.doesNotMatch(output.join(' '), /launched successfully|started/);
});

test('detached reporting waits for an asynchronous failure and logs only its delivery code', async () => {
  const { runInBackground } = await import('../src/lib/telegram/background-task.mjs');
  const logs = [];
  const error = Object.assign(new Error('/botPRIVATE/sendMessage'), { code: 'ECONNRESET' });
  await runInBackground(
    async () => {
      throw error;
    },
    {
      onError: async () => {
        throw error;
      },
      logger: { error: (...args) => logs.push(args.join(' ')) },
    }
  );
  assert.match(logs.join(' '), /ECONNRESET/);
  assert.doesNotMatch(logs.join(' '), /PRIVATE/);
});

test('a failed discovery probe leaves ownership unknown and redacts the Bot API path', async () => {
  const { createTelegramPeerDiscovery } = await import('../src/lib/telegram/peer-discovery.mjs');
  const logs = [];
  const peers = createTelegramPeerDiscovery(
    {
      callApi: async () => {
        throw Object.assign(new Error('abort'), { code: '/botPRIVATE/sendMessage' });
      },
    },
    { startedAt: 0, jitterMs: 0, log: line => logs.push(line) }
  );
  const ctx = { chat: { id: 1 }, message: { date: Math.floor(Date.now() / 1000) } };
  assert.equal(await peers.waitForDiscovery(ctx, () => false, true), false);
  assert.doesNotMatch(logs.join(' '), /PRIVATE/);
});

test('legacy mention labels drop delimiters and HTML names escape markup', async () => {
  const { buildUserMention } = await import('../src/lib/telegram/buildUserMention.mjs');
  assert.equal(buildUserMention({ id: 7, first_name: 'A[B]_C', parseMode: 'Markdown' }), '[AB_C](tg://user?id=7)');
  assert.equal(buildUserMention({ id: 7, first_name: '<A&B>' }), '<a href="tg://user?id=7">&lt;A&amp;B&gt;</a>');
});
