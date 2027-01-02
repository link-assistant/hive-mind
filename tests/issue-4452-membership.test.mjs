// @hive-mind-test-suite default,pr-essential
import { observeRootOutput } from '../src/lib/telegram/state/root-events.mjs';
import { receiptText } from './helpers/telegram-receipt.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { Telegraf, Telegram } from 'telegraf';
import { installTelegramCommandRouting } from '../src/lib/telegram/messages/telegram-command-routing.mjs';
import { installIntake, openIntake, intakeHealth } from '../src/lib/telegram/state/intake.mjs';
import { SOLVE_COMMAND_NAMES } from '../src/lib/telegram/solve/command.mjs';
import { registerSolveQueueCommand } from '../src/lib/telegram/solve/queue-command.mjs';

// Feed the historical text only to local middleware. No CLI or live bot.
const command = '/codex https://github.com/link-assistant/membership-private-canary/issues/4457 —think high —auto-merge';
function update(id, text = command, chat = -1, topic = 33) {
  return { update_id: id, message: { from: { id: 7 }, chat: { id: chat, type: 'supergroup' }, message_id: id, message_thread_id: topic, text, date: 100, entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } };
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'membership-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { dir, startedAt: 90, now: () => state.time, allowed: () => state.allowed };
  const state = { dir, time: 100000, allowed: true, peer: false, offline: true, updates: [], launches: [], writes: [], reads: [], offsets: [] };
  t.mock.method(Telegram.prototype, 'callApi', async (method, payload) => {
    if (method === 'getUpdates') {
      state.offsets.push(payload.offset);
      if (state.interrupted) throw Object.assign(new Error('transport closed'), { name: 'AbortError' });
      return state.updates;
    }
    if (method.startsWith('getChat')) {
      state.reads.push(method);
      if (state.delay) await state.delay;
      if (method === 'getChatAdministrators' && state.throttle) throw Object.assign(new Error('slow down'), { response: { error_code: 429, parameters: { retry_after: 90 } } });
      if (state.offline) throw Object.assign(new Error('membership deadline'), { name: 'AbortError' });
      if (method === 'getChatAdministrators' && state.admins) return state.admins;
      if (method === 'getChatMember' && state.member) return { user: { id: payload.user_id, is_bot: true }, status: state.member };
      if (method === 'getChatAdministrators') return state.peer ? [{ user: { id: 45, is_bot: true, username: 'hive_mind_bot' } }] : [];
      return state.peer ? 2 : 1;
    }
    state.writes.push([method, payload]);
    return { ...receiptText(payload), message_id: payload.message_id || 600 + state.writes.length, chat: { id: payload.chat_id }, message_thread_id: payload.message_thread_id, reply_to_message: { message_id: payload.reply_to_message_id } };
  });
  state.boot = async (id = 10, storeDir = dir) => {
    const bot = new Telegraf('fixture');
    bot.botInfo = { id, username: 'test_bot', is_bot: true };
    state.start = await installIntake(bot, { ...options, dir: storeDir });
    installTelegramCommandRouting(bot, { configuredPeers: state.configuredPeers, identity: { startedAt: 90, getVersion: () => '1.0.0' } });
    registerSolveQueueCommand(bot, { isOldMessage: () => false, isForwardedOrReply: () => false, isGroupChat: () => true, isTopicAuthorized: options.allowed, addBreadcrumb: async () => {}, getSolveQueue: () => ({ formatDetailedStatus: async () => 'Test queue' }) });
    bot.command('codex', async ctx => {
      assert.ok(ctx.intake.queue('job').changes);
      assert.ok(ctx.intake.reserve('job'));
      ctx.intake.identify('worker');
      state.launches.push(ctx.message);
      ctx.intake.launch('worker', 'execution');
      await ctx.reply('Running', { message_thread_id: ctx.message.message_thread_id });
    });
    state.bot = bot;
  };
  state.poll = async (...updates) => {
    state.updates = updates;
    const batch = await state.bot.telegram.callApi('getUpdates', { offset: 0 });
    await Promise.all(batch.map(entry => state.bot.handleUpdate(entry)));
    await setImmediate();
  };
  state.drain = async (id = 10, storeDir = dir) => {
    const store = await openIntake(storeDir, options);
    try {
      await Promise.all(store.due(id).map(entry => state.bot.handleUpdate(entry)));
      await setImmediate();
      await store.deliver(id, state.bot.telegram.callApi.bind(state.bot.telegram));
    } finally {
      store.close();
    }
  };
  await state.boot();
  return state;
}
test('two aborted membership probes around /queue preserve one authorized command through restart', async t => {
  const state = await fixture(t);
  const events = [];
  const logger = { event: (...args) => events.push(args) };
  t.mock.method(console, 'log', (...args) => observeRootOutput(logger, args.join(' ')));
  await state.poll(update(10));
  await state.drain();
  assert.deepEqual(state.reads, ['getChatAdministrators', 'getChatMemberCount']);
  assert.match(state.writes[0]?.[1].text || '', /pending/i);
  assert.equal(state.writes[0][1].message_thread_id, 33);
  assert.equal(state.writes[0][1].reply_to_message_id, 10);
  state.offline = false;
  await state.poll(update(11, '/queue'));
  assert.match(state.writes[1][1].text, /membership.*1/i);
  state.offline = true;
  state.time += 20000;
  await state.drain();
  assert.equal(state.reads.length, 6);
  assert.equal(state.launches.length, 0);
  assert.equal(intakeHealth(state.dir).preview[0].attempts, 2);
  state.time += 25 * 60000;
  state.offline = false;
  await state.boot();
  await state.poll();
  assert.equal(state.offsets.at(-1), 12);
  await state.drain();
  await state.poll(update(10));
  await state.drain();
  assert.deepEqual(state.launches, [update(10).message]);
  assert.equal(state.writes.length, 3);
  assert.equal(state.writes[2][0], 'editMessageText');
  assert.equal(state.writes[2][1].message_id, 601);
  t.mock.method(Date, 'now', () => state.time);
  const health = intakeHealth(state.dir);
  const task = health.recent.find(r => r.queue === 'job');
  assert.deepEqual(
    task.routing.map(event => event.decision),
    ['membership unknown', 'membership unknown', 'claimed']
  );
  assert.ok(task.routing[0].retryAt > 100000);
  assert.deepEqual(
    events.filter(([type]) => type === 'transport_reconciled'),
    [
      ['transport_reconciled', { operation: 'getChatAdministrators', recoveredAttempts: 2 }],
      ['transport_reconciled', { operation: 'getChatMemberCount', recoveredAttempts: 2 }],
    ]
  );
  assert.equal(task.session, 'worker');
  assert.equal(task.delivery, 'delivered');
  assert.equal(task.state, 'launched');
  assert.equal(health.pending, 0);
  JSON.stringify(health, (_key, value) => {
    if (typeof value === 'string') assert.doesNotMatch(value, /membership-private-canary|auto-merge|github/);
    return value;
  });
});
for (const action of ['resend', 'mention', 'peer', 'revoke', 'edit'])
  test('deferred routing disposition after ' + action, async t => {
    const state = await fixture(t);
    await state.poll(update(20));
    await state.drain();
    state.time += 12000;
    state.peer = action === 'peer';
    state.allowed = action !== 'revoke';
    state.offline = false;
    await state.boot();
    if (action === 'edit') await state.poll({ update_id: 21, edited_message: { ...update(20).message, edit_date: 110, text: 'cancelled' } });
    if (action === 'resend' || action === 'mention') await state.poll(update(21, action === 'mention' ? command.replace('/codex', '/codex@test_bot') : command));
    await state.drain();
    await state.drain();
    const health = intakeHealth(state.dir);
    const launch = action === 'resend' || action === 'mention';
    assert.equal(state.launches.length, launch ? 1 : 0);
    assert.ok(health.recent.some(row => row.state === (launch ? 'launched' : action === 'edit' ? 'cancelled' : 'rejected')));
    assert.equal(health.pending, 0);
  });

test('lost polls, interleaved topics, shutdown sync and old gaps do not skip commands or infer missing updates from ID jumps', async t => {
  const state = await fixture(t);
  const poll = () => state.bot.telegram.callApi('getUpdates', { offset: 999 });
  await state.poll(update(31), update(37, command, -2, 31), update(30, '/queue', -1, 22));
  state.time += 1000;
  state.interrupted = true;
  await assert.rejects(poll(), { name: 'FetchError' });
  await assert.rejects(poll(), { name: 'FetchError' });
  assert.ok(intakeHealth(state.dir).polls[0].disconnected);
  state.interrupted = false;
  await state.boot();
  state.updates = [update(44, command, -3, 0)];
  await state.bot.telegram.callApi('getUpdates', { offset: 999, limit: 1 });
  await state.poll(...state.updates);
  assert.deepEqual(state.offsets, [0, 38, 38, 38, 38]);
  assert.equal(intakeHealth(state.dir).pending, 4);
  state.offline = false;
  state.time += 100000;
  await state.drain();
  await state.drain();
  assert.equal(state.launches.length, 3);
  const store = await openIntake(state.dir, { now: () => state.time });
  t.after(() => store.close());
  assert.equal(store.health().topics, 4);
  assert.equal(store.health().gaps.length, 0);
  state.time += 86401000;
  await state.boot();
  await state.poll();
  assert.equal(state.offsets.at(-1), 0);
  assert.match(store.health().gaps[0].reason, /retention/);
  assert.equal(store.health().pending, 0);
});
test('an in-flight membership read never blocks a later addressed command or a polling receipt', { timeout: 5000 }, async t => {
  const state = await fixture(t);
  const delayed = Promise.withResolvers();
  state.delay = delayed.promise;
  const stop = new AbortController();
  t.after(() => stop.abort());
  state.start(stop.signal);
  await state.poll(update(30));
  await setImmediate();
  assert.equal(intakeHealth(state.dir).pending, 1);
  await state.poll(update(35, '/queue@test_bot'));
  assert.equal(state.offsets[1], 31);
  assert.match(state.writes[0][1].text, /Test queue/);
  delayed.resolve();

  await setImmediate();
  assert.equal(state.launches.length, 0);
  assert.equal(intakeHealth(state.dir).preview[0].reason, 'membership unknown');
});

test('trusted history pages are scoped to unresolved and unseen messages in authorized topics', async t => {
  const state = await fixture(t);
  const store = await openIntake(state.dir, { now: () => state.time });
  t.after(() => store.close());
  const pending = update(2);
  const later = update(10, '/queue');
  store.capture(10, [pending, later, update(7, '/version', -2)]);
  const receipt = store.begin(10, later);
  assert.ok(receipt.claim());
  receipt.reply();
  const pages = [];
  const read = async ({ chat, topic, after, unresolved }) => {
    pages.push([chat, topic, after, unresolved]);
    return after === 0 ? [pending, update(13, '/top')] : [];
  };
  const authorize = ctx => ctx.chat.id === -1;
  await store.history(10, 'test_bot', read, authorize);
  await store.history(10, 'test_bot', read, authorize);
  assert.deepEqual(pages, [
    [-1, 33, 0, []],
    [-1, 33, 13, [2, 13]],
  ]);
  assert.deepEqual(
    store
      .due(10)
      .map(u => u.update_id)
      .sort((a, b) => a - b),
    [2, 7, 13]
  );
  await assert.rejects(
    store.history(10, 'test_bot', async () => [update(14, command, -2)], authorize),
    /outside authorized/
  );
  assert.equal(store.health().pending, 3);
});

test('the prefix gate protects every tool alias, bare fallback and sensitive input', async t => {
  const state = await fixture(t);
  const names = [...new Set([...SOLVE_COMMAND_NAMES, 'hive', 'fix', 'limits', 'version', 'top', 'task', 'merge', 'help', 'queue', 'future_command'])];
  const batch = names.map((name, index) => update(100 + index, '/' + name + ' sample'));
  delete batch[0].message.entities;
  await state.poll(...batch);
  assert.equal(intakeHealth(state.dir).pending, names.length);
  assert.equal(state.launches.length, 0);
  await state.poll(update(500, '/auth private-input'));
  assert.match(state.writes.at(-1)[1].text, /input was not saved/);
  assert.doesNotMatch(JSON.stringify(intakeHealth(state.dir)), /private-input/);
});

for (const offline of [true, false])
  test('two authorized peers with different update IDs elect one durable owner, offline=' + offline, async t => {
    const state = await fixture(t);
    state.admins = [10, 45].map(id => ({ user: { id, is_bot: true, username: 'hive_mind_' + id } }));
    state.offline = offline;
    const first = state.bot;
    await state.boot(45);
    const second = state.bot;
    const input = update(90);
    const copy = { ...input, update_id: 9000 };
    const store = await openIntake(state.dir, { now: () => state.time });
    try {
      store.capture(10, [input]);
      store.capture(45, [copy]);
      await Promise.all([first.handleUpdate(input), second.handleUpdate(copy)]);
      for (const id of [10, 45]) await store.deliver(id, first.telegram.callApi.bind(first.telegram));
      assert.equal(state.writes.length, 1);
      assert.equal(state.launches.length, offline ? 0 : 1);
      state.offline = false;
      state.time += 30000;
      for (const id of [45, 10]) {
        await state.boot(id);
        await state.bot.handleUpdate(id === 45 ? copy : input);
      }
      assert.equal(state.launches.length, 1);
      assert.equal(state.writes.filter(([method]) => method === 'sendMessage').length, 1);
      assert.equal(state.writes.at(-1)[1].text, 'Running');
    } finally {
      store.close();
    }
  });
test('a successful count cannot override an administrator 429 or shorten its deadline on restart', async t => {
  const state = await fixture(t);
  state.offline = false;
  state.throttle = true;
  await state.poll(update(99));
  state.time += 89000;
  state.throttle = false;
  await state.boot();
  await state.drain();
  assert.equal(state.reads.length, 2);
  assert.equal(state.launches.length, 0);
  state.time += 1100;
  await state.drain();
  assert.equal(state.launches.length, 1);
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0][1].text, 'Running');
});

for (const peer of [5, 45])
  test('a partial 429 with known peer ' + peer + ' retains the command until membership is certain', async t => {
    const state = await fixture(t);
    state.offline = false;
    state.admins = [{ user: { id: peer, is_bot: true, username: 'hive_mind_bot' } }];
    state.configuredPeers = [{ source: -1, target: peer }];
    await state.boot();
    state.throttle = true;
    state.member = 'administrator';
    await state.poll(update(111));
    state.time += 95000;
    await state.drain();
    assert.equal(
      intakeHealth(state.dir).preview.some(r => r.attempts === 2),
      true
    );
    assert.equal(state.launches.length, 0);
    state.throttle = false;
    state.member = 'left';
    state.configuredPeers = [];
    state.admins = [];
    state.time += 89000;
    await state.drain();
    assert.equal(state.launches.length, 0);
    state.time += 2000;
    await state.boot();
    await state.drain();
    assert.deepEqual(state.launches, [update(111).message]);
  });

test('independent journals resolve a pending command without independently dispatching it', async t => {
  const state = await fixture(t);
  const input = update(112);
  state.offline = false;
  state.admins = [5, 10].map(id => ({ user: { id, is_bot: true, username: 'hive_mind_' + id } }));
  state.member = 'administrator';
  state.throttle = true;
  state.configuredPeers = [{ source: -1, target: 5 }];
  await state.boot();
  await state.poll(input);
  state.time += 91000;
  await state.drain();
  assert.match(state.writes.at(-1)[1].text, /pending/i);
  state.throttle = false;
  state.time += 91000;
  await state.boot();
  await state.drain();
  assert.equal(intakeHealth(state.dir).pending, 0);
  assert.equal(state.writes.at(-1)[0], 'editMessageText');
  assert.match(state.writes.at(-1)[1].text, /not dispatched/i);

  const other = await mkdtemp(join(tmpdir(), 'peer-'));
  t.after(() => rm(other, { recursive: true, force: true }));
  state.configuredPeers = [{ source: -1, target: 10 }];
  await state.boot(5, other);
  await state.poll({ ...input, update_id: 9100 });
  state.time += 20000;
  await state.boot(5, other);
  await state.drain(5, other);
  assert.equal(intakeHealth(other).pending, 0);
  assert.match(state.writes.at(-1)[1].text, /ownership could not be verified/);
  assert.equal(state.launches.length, 0);
});

test('a missing journal cannot silently defer unsaved authentication input', async t => {
  const state = await fixture(t);
  state.offline = false;
  state.peer = true;
  await state.poll(update(113, '/auth private-input'));
  assert.equal(intakeHealth(state.dir).pending, 0);
  assert.match(state.writes.at(-1)[1].text, /input was not saved/);
  assert.doesNotMatch(JSON.stringify(state.writes), /private-input/);
});

test('retention cannot transfer a handled group command to a peer still awaiting routing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-retention-'));
  let now = 100000;
  const options = { now: () => now, retentionDays: 2 };
  let store = await openIntake(dir, options);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const first = update(40);
  const second = { ...first, update_id: 72 };
  store.capture(10, [first]);
  store.capture(20, [second]);
  const owner = store.begin(10, first);
  assert.equal(owner.elect([20]), 'owner');
  assert.equal(owner.claim(), true);
  assert.equal(owner.noReply().changes, 1);
  now += 96 * 3600000;
  store.close();
  store = await openIntake(dir, options);
  store.due(10);
  const peer = store.begin(20, second);
  assert.equal(peer.elect([]), 'other');
  assert.equal(peer.reject('peer owns command').changes, 1);
  store.due(10);
  store.due(20);
  assert.equal(store.health().recent.length, 0);
});

test('a group command first backfilled by a different bot after pruning still has an owner', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-archive-'));
  let now = 100000;
  const store = await openIntake(dir, { now: () => now, retentionDays: 2 });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const input = update(73);
  store.capture(10, [input]);
  const first = store.begin(10, input);
  assert.equal(first.elect([]), 'owner');
  assert.ok(first.claim());
  assert.equal(first.noReply().changes, 1);
  now += 96 * 3600000;
  store.due(10);
  assert.equal(store.health().recent.length, 0);
  const late = { ...input, update_id: 9500 };
  store.capture(20, [late], undefined, true);
  assert.equal(store.begin(20, late).elect([]), 'other');
  const separate = { ...late, update_id: 9501, message: { ...late.message, business_connection_id: 'other-connection' } };
  store.capture(20, [separate], undefined, true);
  assert.equal(store.begin(20, separate).elect([]), 'owner');
});
