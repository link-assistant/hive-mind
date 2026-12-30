// @hive-mind-test-suite default,pr-essential
import { receiptText } from './helpers/telegram-receipt.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Telegraf } from 'telegraf';
import { protocols } from '../src/lib/telegram/state/adapters.mjs';
import { getProvider } from '../src/lib/git-hosting/index.mjs';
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
        return { ...receiptText(payload), message_id: 99, chat: { id: payload.chat_id } };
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
      if (td) return { _: 'message', chat_id: 7, content: { _: 'messageText', text: request.input_message_content.text }, id: 18 };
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

function accountFixture(kind, effects) {
  const td = kind === 'tdl';
  async function invoke(request) {
    effects.push(request);
    if (effects.length === 1) throw Object.assign(new Error('lost response'), { code: 'ECONNRESET' });
    if (td) return { _: 'message', chat_id: 7, content: { _: 'messageText', text: request.input_message_content.text }, id: 18, topic_id: request.topic_id };
    return { updates: [{ _: 'updateMessageID', random_id: request.params.random_id, id: 18 }] };
  }
  const adapter = { kind, protocol: protocols[kind], invoke, client: { invoke } };
  const parts = ['one', 'two'].map(text => (td ? { chat_id: 7, topic_id: { _: 'messageTopicForum', forum_topic_id: 2 }, input_message_content: { _: 'inputMessageText', text: { text } } } : { peer: { _: 'inputPeerUser', user_id: 7 }, reply_to: { _: 'inputReplyToMessage', reply_to_msg_id: 8, top_msg_id: 2 }, message: text }));
  return { adapter, parts };
}
const original = { id: 'message:7:8', chat: 7, topic: 2, message: 8, body: { text: '/limits secret' } };
for (const kind of accounts)
  test(kind + ' commits incoming pages before cursor advancement and retries only unresolved effects', async t => {
    const { store, clock, options } = await fixture(t);
    const effects = [];
    const { adapter, parts } = accountFixture(kind, effects);
    const client = store.account(10, adapter);
    const updates = [original, { ...original, id: 'edit:7:8:1' }, { ...original, id: 'callback:43', message: 9 }];
    const page = { cursor: { pts: 23 }, updates };
    const handled = [];
    const handle = async ({ event, operation }) => {
      handled.push(operation);
      if (event.id === original.id) return { parts, result: { value: 'private' } };
      return { disposition: 'filtered' };
    };
    await assert.rejects(client.sync({ receive: async () => ({ ...page, updates: [original, {}] }), handle }), /Invalid/);
    assert.equal(store.health().accounts.pending, 0);
    await client.sync({
      receive: async ({ cursor }) => {
        assert.equal(cursor, null);
        return page;
      },
    });
    assert.equal(store.health().accounts.pending, 3);
    clock.time += 96 * 3600000;
    const reopened = await openIntake(options.dir, options);
    t.after(() => reopened.close());
    const resumed = reopened.account(10, adapter, async () => ({ status: 'confirmed', messageId: 17 }));
    await resumed.sync({
      receive: async ({ cursor }) => {
        assert.deepEqual(cursor, page.cursor);
        return page;
      },
      handle,
    });
    assert.equal(handled.length, 3);
    assert.equal(new Set(handled).size, 3);
    assert.equal(effects.length, 1);
    assert.equal(store.health().accounts.scopes[0].processed, 9);
    assert.equal(store.health().accounts.scopes[0].unresolved, 1);
    assert.doesNotMatch(JSON.stringify(store.health()), /secret|private|message:7|"pts"/);
    clock.time += 60000;
    await resumed.sync({ handle });
    await resumed.sync({ handle });
    assert.equal(effects.length, 2);
    assert.equal(handled.length, 3);
    assert.equal(store.health().accounts.pending, 0);
    assert.equal(resumed.status(handled[0]).receipt.messageId, 17);
    assert.equal(resumed.status(handled[0], 1).receipt.messageId, 18);
    assert.throws(() => reopened.account(10, accountFixture(kind === 'tdl' ? 'gramjs' : 'tdl', []).adapter), /changed/);
  });

test('account takeover fences stale pages and requires proof before resuming an interrupted handler', async t => {
  const { store, clock, options } = await fixture(t);
  const { adapter, parts } = accountFixture('gramjs', []);
  const first = store.account(10, adapter);
  const reopened = await openIntake(options.dir, options);
  t.after(() => reopened.close());
  const second = reopened.account(10, adapter);
  let calls = 0;
  const handle = async () => {
    calls++;
    throw new Error('ambiguous');
  };
  const receive = async () => ({ cursor: 2, updates: [original] });
  await assert.rejects(
    first.sync({
      receive: async () => {
        await assert.rejects(second.sync({ receive }), /owner/);
        clock.time += 60000;
        await second.sync({ receive, handle });
        return { cursor: 1, updates: [{ ...original, id: 'late' }] };
      },
    }),
    /owner/
  );
  clock.time += 60000;
  await second.sync({
    handle,
    receive: async ({ cursor }) => {
      assert.equal(cursor, 2);
      return receive();
    },
  });
  assert.equal(calls, 1);
  assert.equal(store.health().accounts.pending, 1);
  clock.time += 60000;
  await second.sync({ handle, reconcile: async () => ({ status: 'confirmed', outcome: { parts } }) });
  assert.equal(calls, 1);
  assert.ok(store.health().events.outbound.some(row => row.status === 'verify'));
});

test('a missing account reply is visible and cannot be satisfied by a later no-reply disposition', async t => {
  const { store } = await fixture(t);
  const client = store.account(10, accountFixture('mtproto', []).adapter);
  const receive = async () => ({ cursor: 5, updates: [original, { ...original, id: 'other', chat: 8 }] });
  await client.sync({ receive, handle: async ({ event }) => (event.chat === 8 ? { disposition: 'no-reply' } : undefined) });
  const health = store.health().accounts;
  assert.equal(health.pending, 1);
  assert.equal(health.inbound.find(r => r.state === 'missing').total, 1);
  assert.throws(() => client.supplyReply(original.id, [{}]), /Invalid/);
  const { parts } = accountFixture('mtproto', []);
  assert.equal(client.supplyReply(original.id, parts), true);
  assert.equal(client.supplyReply(original.id, parts), false);
  assert.equal(store.health().accounts.pending, 1);
});

for (const kind of accounts.filter(name => name !== 'tdl'))
  test(kind + ' bootstraps the current account state once and resumes slices without skipping an unverified interval', async t => {
    const { store, options } = await fixture(t);
    const initial = { pts: 12, qts: 0, date: 100, seq: 4 };
    const checkpoint = { ...initial, pts: 13 };
    const calls = [];
    let response = { _: 'updates.state', ...initial };
    const adapter = {
      kind,
      protocol: 'mtproto',
      async invoke(request) {
        calls.push(request);
        return response;
      },
    };
    const normalize = (update, group) => ({ ...original, id: group + ':' + update.id });
    const first = store.account(10, adapter);
    await first.sync({ receive: first.difference(normalize) });
    assert.equal(calls[0].method, 'updates.getState');
    assert.equal(store.health().accounts.pending, 0);
    response = { _: 'updates.differenceSlice', intermediate_state: checkpoint, new_messages: [{ id: 8 }], other_updates: [{ id: 8 }], new_encrypted_messages: [] };
    await first.sync({ receive: first.difference(normalize) });
    assert.equal(calls[1].method, 'updates.getDifference');
    assert.equal(calls[1].params.pts, 12);
    assert.equal(store.health().accounts.pending, 2);
    const db = await openIntake(options.dir, options);
    t.after(() => db.close());
    const client = db.account(10, adapter);
    const receive = client.difference(normalize);
    response = { _: 'updates.differenceTooLong', pts: 50000 };
    await assert.rejects(client.sync({ receive }), /gap/);
    assert.equal(store.health().accounts.streams[0].fault, 'gap');
    response = { className: 'updates.Difference', state: initial, newMessages: [], otherUpdates: [], newEncryptedMessages: [] };
    await assert.rejects(client.sync({ receive }), /cursor/);
    response = { className: 'updates.DifferenceEmpty', date: 150, seq: 5 };
    await client.sync({ receive });
    response = { className: 'updates.Difference', state: { ...checkpoint, date: 160, seq: 6 }, newMessages: [], otherUpdates: [], newEncryptedMessages: [] };
    await client.sync({ receive });
    assert.equal(calls.at(-1).params.date, 150);
    assert.ok(calls.slice(2).every(call => call.params.pts === 13));
    assert.equal(store.health().accounts.pending, 2);
  });

test('periodic account startup processes retained work, stops cleanly and preserves deduplication after pruning', async t => {
  const { store, clock } = await fixture(t);
  const client = store.account(10, accountFixture('mtproto', []).adapter);
  const receive = async () => ({ cursor: 5, updates: [original] });
  await client.sync({ receive });
  const controller = new AbortController();
  let calls = 0;
  const handle = async () => {
    calls++;
    return { disposition: 'no-reply' };
  };
  const running = client.start({ handle, signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await running;
  assert.equal(calls, 1);
  assert.equal(store.health().accounts.pending, 0);
  clock.time += 8 * 86400000;
  await client.sync({ handle });
  assert.deepEqual(store.health().accounts.inbound, []);
  await client.sync({ handle, receive });
  assert.equal(calls, 1);
});

test('TDLib commits each push before returning to the client and detaches on abort or a rejected event', async t => {
  const { store, options } = await fixture(t);
  const { EventEmitter } = await import('node:events');
  const source = new EventEmitter();
  source.invoke = assert.fail;
  const client = store.account(10, { kind: 'tdl', protocol: 'tdlib', client: source });
  const control = new AbortController();
  const faults = [];
  const attach = () => client.listen({ normalize: update => ({ ...original, body: update.message }), signal: control.signal, onError: error => faults.push(error) });
  attach();
  const update = { _: 'updateNewMessage', message: { chat_id: 7, id: 8 } };
  source.emit('update', update);
  source.emit('update', update);
  assert.equal(store.health().accounts.pending, 1);
  source.emit('update', { ...update, message: { ...update.message, id: 9 } });
  assert.equal(source.listenerCount('update'), 0);
  assert.equal(faults.length, 1);
  assert.equal(store.health().accounts.streams[0].fault, 'gap');
  attach();
  control.abort();
  assert.equal(source.listenerCount('update'), 0);
  const restart = await openIntake(options.dir, options);
  t.after(() => restart.close());
  await restart.account(10, { kind: 'tdl', protocol: 'tdlib', client: source }).sync({
    handle: ({ event }) => {
      assert.deepEqual(event.body, update.message);
      return { disposition: 'no-reply' };
    },
  });
  assert.equal(store.health().accounts.pending, 0);
});

test('MTProto channel checkpoints are isolated from global cursors, validate scope and survive restart', async t => {
  const { store, options } = await fixture(t);
  const calls = [];
  let reply;
  const adapter = {
    kind: 'mtproto',
    protocol: 'mtproto',
    invoke: async request => {
      calls.push(request);
      return reply;
    },
  };
  const channel = { _: 'inputChannel', channel_id: 123, access_hash: '42' };
  const normalize = m => ({ ...original, id: 'channel:123:' + m.id, chat: -1000000000123 });
  const sync = (db, pts = 7) => db.account(10, adapter).syncChannel({ channel, pts, normalize });
  reply = { _: 'updates.channelDifference', pts: 8, new_messages: [{ id: 8, peer_id: { channel_id: 124 } }], other_updates: [] };
  await assert.rejects(sync(store), /channel/);
  reply.new_messages[0].peer_id.channel_id = 123;
  await sync(store);
  assert.equal(store.health().accounts.pending, 1);
  const restart = await openIntake(options.dir, options);
  t.after(() => restart.close());
  reply = { _: 'updates.channelDifferenceTooLong', pts: 90 };
  await assert.rejects(sync(restart), /gap/);
  assert.equal(store.health().accounts.channels[0].fault, 'gap');
  reply = { _: 'updates.channelDifferenceEmpty', pts: 8 };
  await sync(restart, 900);
  assert.deepEqual(
    calls.map(c => c.params.pts),
    [7, 7, 8, 8]
  );
  assert.ok(calls.every(c => c.method === 'updates.getChannelDifference'));
  assert.equal(store.health().accounts.streams[0].seen, null);
});

for (const [provider, repository, path] of [
  ['github', 'https://github.com/team/project', 'issues/17'],
  ['gitlab', 'https://gitlab.com/team/group/project', '-/issues/17'],
  ['bitbucket', 'https://bitbucket.org/team/project', 'issues/17'],
]) {
  test(provider + ' uses one journal owner across throttling, truncated creation and delayed native issue readback', async t => {
    const { options, clock } = await fixture(t);
    const request = { update_id: 7, message: { date: 100, message_id: 44, chat: { id: 5, type: 'private' }, from: { id: 5 }, text: '/task ' + repository + '\nRepair' } };
    const input = { repository: { url: repository }, title: 'Repair', body: 'Repair' };
    const url = repository + '/' + path;
    const writes = [];
    const reads = [];
    const fetch = async (endpoint, init) => {
      if (init.method === 'POST') {
        writes.push(JSON.parse(init.body));
        if (writes.length === 1) return new globalThis.Response('', { status: 429, headers: { 'Retry-After': '60' } });
        return new globalThis.Response('{"id":', { status: 201 });
      }
      reads.push(endpoint);
      const native = { github: { number: 17, html_url: url }, gitlab: { iid: 17, web_url: url }, bitbucket: { id: 17, links: { html: { href: url } } } }[provider];
      const rows = reads.length === 1 ? [] : [{ ...writes[1], id: 17, ...(reads.length > 2 && native) }];
      return globalThis.Response.json(provider === 'bitbucket' ? { values: rows } : rows);
    };
    const issueProvider = (name, config) => getProvider(name, { ...config, apiOnly: true, env: {}, fetch });
    const open = async () => {
      const store = await openIntake(options.dir, { ...options, issueProvider });
      t.after(() => store.close());
      return store;
    };
    const submitted = await open();
    submitted.capture(10, [request]);
    const submit = async (store, update) => {
      const receipt = store.begin(10, update);
      assert.ok(receipt.claim());
      await receipt.createIssue(input);
    };
    await submit(submitted, request);
    assert.equal(writes.length, 1);
    const next = await open();
    clock.time += 59000;
    assert.deepEqual(next.due(10), []);
    clock.time += 1000;
    await submit(next, next.due(10)[0]);
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1], writes[0]);
    assert.match(JSON.stringify(writes[1]), /hive-mind:task-issue:/);
    const recovered = await open();
    const replies = [];
    for (let i = 1; i <= 3; i++) {
      clock.time += 300000;
      await recovered.deliver(10, async (method, payload) => {
        replies.push(payload.text);
        return { ...receiptText(payload), chat: request.message.chat, message_id: 50, reply_to_message: request.message };
      });
      assert.equal(reads.length, i);
      assert.equal(replies.length, i === 3 ? 1 : 0);
      assert.equal(writes.length, 2);
    }
    assert.ok(replies[0].includes(url));
  });
}

for (const resolution of ['takeover', 'cancel', 'expiry']) {
  test('a stale absent result cannot dispatch a TDLib write after ' + resolution, { timeout: 5000 }, async t => {
    const { store, options, clock } = await fixture(t);
    const effects = [];
    const { adapter, parts } = accountFixture('tdl', effects);
    const reading = Promise.withResolvers();
    const delayed = Promise.withResolvers();
    const first = store.account(10, adapter, async () => {
      reading.resolve();
      return delayed.promise;
    });
    first.enqueue('lease', [parts[0]]);
    await first.recover();
    assert.equal(first.status('lease').status, 'verify');
    clock.time += 60000;
    const stale = first.recover();
    await reading.promise;
    clock.time += 60000;
    const other = await openIntake(options.dir, options);
    t.after(() => other.close());
    const successor = other.account(10, adapter, async () => ({ status: 'absent' }));
    if (resolution === 'takeover') await successor.recover();
    if (resolution === 'cancel') assert.ok(successor.cancel('lease'));
    delayed.resolve({ status: 'absent' });
    await stale;
    assert.equal(effects.length, resolution === 'takeover' ? 2 : 1);
    if (resolution === 'expiry') await successor.recover();
    assert.equal(successor.status('lease').status, resolution === 'cancel' ? 'cancelled' : 'confirmed');
    assert.equal(effects.length, resolution === 'cancel' ? 1 : 2);
  });
}
test('a confirmed operation cannot silently acknowledge a different account message after restart', async t => {
  const { store, options } = await fixture(t);
  const effects = [];
  const { adapter, parts } = accountFixture('tdl', effects);
  const first = store.account(10, adapter);
  first.enqueue('sent', [parts[0]]);
  await first.recover();
  const reopened = await openIntake(options.dir, { ...options, now: () => 200000 });
  t.after(() => reopened.close());
  const resumed = reopened.account(10, adapter, async () => ({ status: 'confirmed', messageId: 10 }));
  await resumed.recover();
  assert.equal(resumed.status('sent').status, 'confirmed');
  resumed.enqueue('sent', [parts[0]]);
  assert.throws(() => resumed.enqueue('sent', [parts[1]]), /identity conflict/);
  assert.throws(() => resumed.enqueue('sent', [{ ...parts[0], chat_id: 9 }]), /identity conflict/);
  assert.equal(effects.length, 1);
});

for (const kind of accounts)
  test(kind + ' rejects cross-chat and cross-topic reply parts before dispatch and accepts a corrected reply after restart', async t => {
    const { store, options } = await fixture(t);
    const effects = [];
    const { adapter, parts } = accountFixture(kind, effects);
    const td = kind === 'tdl';
    const wrongChat = td ? { ...parts[0], chat_id: 99 } : { ...parts[0], peer: { _: 'inputPeerSelf' } };
    const wrongTopic = td ? { ...parts[0], topic_id: { _: 'messageTopicForum', forum_topic_id: 4 } } : { ...parts[0], reply_to: { _: 'inputReplyToMessage', reply_to_msg_id: 8, top_msg_id: 4 } };
    const client = store.account(10, adapter);
    let calls = 0;
    await client.sync({
      receive: async () => ({ cursor: 1, updates: [original] }),
      handle: ({ event }) => {
        calls++;
        event.chat = 99;
        return { parts: [parts[0], wrongChat] };
      },
    });
    assert.equal(effects.length, 0);
    assert.equal(store.health().accounts.inbound[0].state, 'missing');
    const next = await openIntake(options.dir, options);
    t.after(() => next.close());
    const resumed = next.account(10, adapter);
    const noTopic = td ? { ...parts[0], topic_id: undefined } : { ...parts[0], reply_to: undefined };
    const wrongReply = td ? { ...parts[0], reply_to: { _: 'inputMessageReplyToMessage', message_id: 9 } } : { ...parts[0], reply_to: { ...parts[0].reply_to, reply_to_msg_id: 9 } };
    assert.throws(() => resumed.supplyReply(original.id, [noTopic]), /Invalid/);
    assert.throws(() => resumed.supplyReply(original.id, [wrongReply]), /Invalid/);
    assert.throws(() => resumed.supplyReply(original.id, [wrongTopic]), /Invalid/);
    assert.throws(() => resumed.supplyReply(original.id, [wrongChat]), /Invalid/);
    assert.ok(resumed.supplyReply(original.id, [parts[0]]));
    await resumed.sync({ handle: assert.fail });
    assert.equal(calls, 1);
    assert.equal(effects.length, 1);
  });

test('TDLib receipt for a different topic cannot complete a reply', async t => {
  const { store } = await fixture(t);
  const { adapter, parts } = accountFixture('tdl', []);
  adapter.client.invoke = async request => ({ _: 'message', chat_id: 7, content: { _: 'messageText', text: request.input_message_content.text }, id: 18, topic_id: { _: 'messageTopicForum', forum_topic_id: 9 } });
  const client = store.account(10, adapter);
  client.enqueue('topic', [parts[0]]);
  await client.recover();
  assert.equal(client.status('topic').status, 'verify');
});

test('conflicting native IDs for one MTProto random_id leave the outcome unresolved', async t => {
  const { store } = await fixture(t);
  const { adapter, parts } = accountFixture('gramjs', []);
  adapter.invoke = async ({ params }) => ({ updates: [17, 18].map(id => ({ _: 'updateMessageID', random_id: params.random_id, id })) });
  const client = store.account(10, adapter);
  client.enqueue('mapping', [parts[0]]);
  await client.recover();
  assert.equal(client.status('mapping').status, 'verify');
});

for (const channel of [false, true])
  test((channel ? 'channel' : 'global') + ' account intake honors the native flood wait across owner changes', async t => {
    const { store, options, clock } = await fixture(t);
    let calls = 0;
    const invoke = async () => {
      if (++calls === 1) throw Object.assign(new Error('wait'), { error_code: 420, error_message: 'FLOOD_WAIT_180' });
      return channel ? { _: 'updates.channelDifferenceEmpty', pts: 8 } : { _: 'updates.state', pts: 7, qts: 0, seq: 1, date: 90 };
    };
    const sync = db => {
      const client = db.account(10, { kind: 'mtproto', protocol: 'mtproto', invoke });
      return channel ? client.syncChannel({ channel: { channel_id: 11 }, pts: 7, normalize: assert.fail }) : client.sync({ receive: client.difference(assert.fail) });
    };
    await assert.rejects(sync(store), /wait/);
    const next = await openIntake(options.dir, options);
    t.after(() => next.close());
    clock.time += 179999;
    const state = next.health().accounts[channel ? 'channels' : 'streams'][0];
    assert.equal(state.fault, 'throttled');
    assert.equal(state.retryAt, clock.time + 1);
    await assert.rejects(sync(next), /deferred/);
    assert.equal(calls, 1);
    clock.time++;
    await sync(next);
    assert.equal(calls, 2);
  });

test('native FLOOD_WAIT is a refusal with a retry deadline, never an ambiguous accepted send', async t => {
  const { store, options, clock } = await fixture(t);
  const { adapter, parts } = accountFixture('gramjs', []);
  const calls = [];
  adapter.invoke = async request => {
    calls.push(request.params.random_id);
    if (calls.length === 1) throw Object.assign(new Error('wait'), { code: 420, errorMessage: 'FLOOD_WAIT_180' });
    return { _: 'updateShortSentMessage', id: 78 };
  };
  const client = store.account(10, adapter);
  client.enqueue('floor', [parts[0]]);
  await client.recover();
  assert.equal(client.status('floor').status, 'ready');
  const next = await openIntake(options.dir, options);
  t.after(() => next.close());
  const resumed = next.account(10, adapter);
  clock.time += 179999;
  await resumed.recover();
  assert.equal(calls.length, 1);
  clock.time++;
  await resumed.recover();
  assert.deepEqual(calls, [calls[0], calls[0]]);
  assert.equal(resumed.status('floor').status, 'confirmed');
});

test('MTProto channel replies use signed dialog IDs and reject contradictory peer and topic fields', async t => {
  const { store } = await fixture(t);
  const { adapter } = accountFixture('gramjs', []);
  const calls = [];
  adapter.invoke = async request => {
    calls.push(request);
    return { className: 'UpdateShortSentMessage', id: 78 };
  };
  const client = store.account(10, adapter);
  const chat = -1000000000042;
  const updates = [1, 2].map(topic => ({ ...original, id: 'channel-' + topic, topic, chat }));
  await client.sync({ receive: async () => ({ cursor: 1, updates }), handle: () => undefined });
  const peer = { className: 'InputPeerChannel', channelId: '42' };
  const replyTo = { className: 'InputReplyToMessage', replyToMsgId: 8 };
  const part = { peer, replyTo, message: 'ok' };
  assert.throws(() => client.supplyReply('channel-1', [{ ...part, peer: { ...peer, channel_id: 99 } }]), /Invalid/);
  assert.throws(() => client.supplyReply('channel-1', [{ ...part, replyTo: { ...replyTo, replyToPeerId: { _: 'inputPeerSelf' } } }]), /Invalid/);
  assert.throws(() => client.supplyReply('channel-2', [{ ...part, replyTo: { ...replyTo, topMsgId: 2, top_msg_id: 3 } }]), /Invalid/);
  assert.ok(client.supplyReply('channel-1', [part]));
  assert.ok(client.supplyReply('channel-2', [{ ...part, replyTo: { ...replyTo, replyToMsgId: 2 } }]));
  await client.recover();
  assert.equal(calls.length, 2);
  assert.equal(store.health().accounts.pending, 0);
});

test('TDLib rate limit and verification wait survive reconnect without treating ambiguous text as a refusal', async t => {
  const { store, clock } = await fixture(t);
  const { adapter, parts } = accountFixture('tdl', []);
  let sends = 0;
  let reads = 0;
  adapter.client.invoke = async () => {
    if (++sends === 1) throw Object.assign(new Error('Too Many Requests: retry after 75'), { code: 429 });
    throw new Error('FLOOD_WAIT_75');
  };
  const client = store.account(10, adapter, async () => {
    if (++reads === 1) throw Object.assign(new Error('Too Many Requests: retry after 90'), { code: 429 });
    return { status: 'confirmed', messageId: 18 };
  });
  client.enqueue('wait', [parts[0]]);
  await client.recover();
  clock.time += 74999;
  await client.recover();
  assert.equal(sends, 1);
  clock.time++;
  await client.recover();
  assert.equal(client.status('wait').status, 'verify');
  clock.time += 60000;
  await client.recover();
  clock.time += 89999;
  await client.recover();
  assert.equal(reads, 1);
  clock.time++;
  await client.recover();
  assert.equal(client.status('wait').status, 'confirmed');
  assert.equal(sends, 2);
  assert.equal(reads, 2);
});

test('teleproto channel delay, timeout and flood wait leave the cursor at the last committed page', async t => {
  const { store, clock, options } = await fixture(t);
  const { adapter } = accountFixture('teleproto', []);
  const slow = Promise.withResolvers();
  const calls = [];
  adapter.invoke = async request => {
    calls.push(request);
    if (calls.length === 1) return slow.promise;
    if (calls.length === 2) throw Object.assign(new Error('Timeout'), { code: -503, errorMessage: 'Timeout' });
    if (calls.length === 3) throw Object.assign(new Error('wait'), { code: 420, errorMessage: 'FLOOD_WAIT', seconds: 8 });
    return { _: 'updates.channelDifferenceEmpty', pts: 9 };
  };
  const sync = db => db.account(10, adapter).syncChannel({ channel: { channel_id: 123 }, pts: 7, normalize: m => ({ ...original, id: 'channel:123:' + m.id, chat: -1000000000123 }) });
  const first = sync(store);
  clock.time += 20000;
  await assert.rejects(sync(store), /lease|busy|active|owner/);
  slow.resolve({ _: 'updates.channelDifference', pts: 8, new_messages: [{ id: 8, peer_id: { channel_id: 123 } }], other_updates: [] });
  await first;
  await assert.rejects(sync(store), /Timeout/);
  assert.equal(store.health().accounts.channels[0].fault, 'timeout');
  await assert.rejects(sync(store), /wait/);
  const next = await openIntake(options.dir, options);
  t.after(() => next.close());
  clock.time += 7999;
  await assert.rejects(sync(next), /deferred/);
  clock.time++;
  await sync(next);
  assert.equal(next.health().accounts.pending, 1);
  assert.deepEqual(
    calls.map(({ method, params }) => [method, params.pts, 'waitTime' in params]),
    [7, 8, 8, 8].map(pts => ['updates.getChannelDifference', pts, false])
  );
});

test('teleproto never replays an ambiguous send as a media download retry', async t => {
  const { store } = await fixture(t);
  const { adapter, parts } = accountFixture('teleproto', []);
  const calls = [];
  adapter.invoke = async request => {
    calls.push(request.method);
    throw Object.assign(new Error('Timeout'), { code: -503, errorMessage: 'Timeout' });
  };
  const client = store.account(10, adapter);
  client.enqueue('write', [parts[0]]);
  await client.recover();
  await client.recover();
  assert.equal(client.status('write').status, 'verify');
  assert.deepEqual(calls, ['messages.sendMessage']);
});

for (const kind of accounts) {
  test(kind + ' keeps contradictory content unresolved without replaying or advancing', async t => {
    const { store, clock } = await fixture(t);
    const { adapter, parts } = accountFixture(kind, []);
    let sends = 0;
    const invoke = async request => {
      sends++;
      return kind === 'tdl'
        ? { _: 'message', chat_id: 7, id: 18, topic_id: request.topic_id, content: { _: 'messageText', text: { text: 'on' } } }
        : {
            updates: [
              { _: 'updateMessageID', random_id: request.params.random_id, id: 18 },
              { _: 'updateNewMessage', message: { _: 'message', id: 18, message: 'old' } },
            ],
          };
    };
    adapter.client.invoke = adapter.invoke = invoke;
    const client = store.account(10, adapter);
    client.enqueue('stale', parts);
    await client.recover();
    clock.time += 60000;
    await client.recover();
    assert.equal(client.status('stale').status, 'verify');
    assert.equal(client.status('stale', 1).attempts, 0);
    assert.equal(sends, 1);
  });
}

test('TDLib text receipts reject a changed hidden destination', async t => {
  const { store } = await fixture(t);
  const { adapter, parts } = accountFixture('tdl', []);
  const entity = url => ({ _: 'textEntity', offset: 0, length: 3, type: { _: 'textEntityTypeTextUrl', url } });
  const wanted = entity('https://example.com/new');
  parts[0].input_message_content.text.entities = [wanted];
  adapter.client.invoke = async request => ({ _: 'message', chat_id: 7, topic_id: request.topic_id, id: 18, content: { _: 'messageText', text: { text: 'one', entities: [entity('https://example.com/old')] } } });
  const client = store.account(10, adapter);
  client.enqueue('wrong-link', [parts[0]]);
  await client.recover();
  assert.equal(client.status('wrong-link').status, 'verify');
});

test('aborting during channel normalization rolls back the whole page and reuses the last checkpoint', async t => {
  const { store } = await fixture(t);
  const checkpoints = [];
  const channel = { channel_id: 123 };
  const { adapter } = accountFixture('mtproto', []);
  adapter.invoke = async ({ params }) => {
    checkpoints.push(params.pts);
    return {
      _: 'updates.channelDifference',
      pts: 9,
      new_messages: [
        { id: 8, peer_id: channel },
        { id: 9, peer_id: channel },
      ],
      other_updates: [],
    };
  };
  const client = store.account(10, adapter);
  const controller = new AbortController();
  const normalize = message => ({ ...original, id: 'event:' + message.id });
  await assert.rejects(
    client.syncChannel({
      channel,
      pts: 7,
      signal: controller.signal,
      normalize: message => {
        if (message.id === 9) controller.abort();
        return normalize(message);
      },
    }),
    { name: 'AbortError' }
  );
  assert.equal(store.health().accounts.pending, 0);
  await client.syncChannel({ channel, pts: 7, normalize });
  assert.deepEqual(checkpoints, [7, 7]);
  assert.equal(store.health().accounts.pending, 2);
});

test('conflicting channel identities never advance an authorized cursor', async t => {
  const { store } = await fixture(t);
  const { adapter } = accountFixture('teleproto', []);
  const channel = { channel_id: 123 };
  const message = { id: 8, peer_id: { channel_id: 123, channelId: 124 } };
  adapter.invoke = async () => ({ _: 'updates.channelDifference', pts: 8, new_messages: [message], other_updates: [] });
  const sync = () => store.account(10, adapter).syncChannel({ channel, pts: 7, normalize: () => original });
  await assert.rejects(sync(), /channel/);
  message.peer_id = channel;
  message.peerId = { channelId: 124 };
  await assert.rejects(sync(), /channel/);
  assert.equal(store.health().accounts.pending, 0);
  assert.equal(store.health().accounts.channels[0].fault, 'gap');
});

test('interrupted account serialization never commits a cursor without its events', async t => {
  const { store } = await fixture(t);
  const client = store.account(10, accountFixture('mtproto', []).adapter);
  const controller = new AbortController();
  const receive = async () => ({
    cursor: 8,
    updates: [
      {
        ...original,
        body: {
          toJSON() {
            controller.abort();
            return 'event';
          },
        },
      },
    ],
  });
  await assert.rejects(client.sync({ receive, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(store.health().accounts.pending, 0);
  await client.sync({
    receive: async ({ cursor }) => {
      assert.equal(cursor, null);
      return { cursor: 8, updates: [original] };
    },
  });
  assert.equal(store.health().accounts.pending, 1);
});
