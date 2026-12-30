/** @hive-mind-test-suite default,pr-essential */
import { receiptText } from './helpers/telegram-receipt.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openIntake } from '../src/lib/telegram/state/intake.mjs';
const fixture = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'intake-worker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const updates = [957734556, 957734557].map(id => ({ update_id: id, message: { date: 100, message_id: id, chat: { id: 21, type: 'supergroup' }, from: { id: 14 }, text: '/limits' } }));
test('distinct lookup requests deferred together survive restart without collapsing into one launch', async t => {
  const dir = await fixture(t);
  let store = await openIntake(dir, { now: () => 100000 });
  store.capture(10, updates);
  for (const u of updates) store.begin(10, u).defer(100);
  store.close();
  store = await openIntake(dir, { now: () => 110000 });
  t.after(() => store.close());
  const due = store.due(10);
  assert.equal(due.length, 2);
  for (const update of due) {
    const receipt = store.begin(10, update);
    assert.ok(receipt?.claim());
    assert.ok(receipt.beginLookup());
    assert.equal(store.begin(10, update), false);
  }
});

import { DatabaseSync } from 'node:sqlite';
import { openBackgroundIntake } from '../src/lib/telegram/state/intake-background.mjs';
import { installIntake } from '../src/lib/telegram/state/intake-client.mjs';

test('receipt worker keeps timers moving during a competing SQLite writer and delivers each result once', { timeout: 15000 }, async t => {
  const dir = await fixture(t);
  let store = await openBackgroundIntake(dir);
  t.after(() => store.close());
  const separate = new DatabaseSync(join(dir, 'telegram-intake.sqlite'));
  separate.exec('BEGIN IMMEDIATE');
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  const release = setTimeout(() => separate.exec('ROLLBACK'), 150);
  try {
    assert.deepEqual(
      await store.capture(10, updates),
      updates.map(u => u.update_id)
    );
    assert.ok(ticks >= 3);
  } finally {
    clearTimeout(release);
    clearInterval(timer);
    separate.close();
  }
  await store.close();
  store = await openBackgroundIntake(dir);
  const replies = [];
  const call = async (method, payload, { signal }) => {
    assert.equal(signal.aborted, false);
    replies.push(payload.reply_to_message_id);
    return { ...receiptText(payload), message_id: replies.length, chat: { id: 21 }, reply_to_message: { message_id: payload.reply_to_message_id } };
  };
  for (const update of await store.due(10)) {
    const receipt = await store.begin(10, update);
    assert.equal(await receipt.claim(), true);
    assert.ok(await receipt.beginLookup());
    assert.ok(await receipt.saveResult(null, 'CPU usage'));
    await store.results.deliver(10, call, { id: update.update_id });
  }
  await store.close();
  store = await openBackgroundIntake(dir);
  await store.deliver(10, call);
  assert.deepEqual(
    replies,
    updates.map(u => u.update_id)
  );
  assert.deepEqual(await store.due(10), []);
});

test('worker polling captures before advancing, rejects invalid updates and retains queue claims', { timeout: 15000 }, async t => {
  const dir = await fixture(t);
  let handle;
  let batch = updates;
  const bot = {
    botInfo: { id: 10 },
    telegram: { callApi: async () => batch },
    use: middleware => {
      handle = middleware;
    },
    handleUpdate() {},
  };
  await installIntake(bot, { dir, allowed: () => true });
  t.after(() => bot.telegram.closeIntake());
  const polled = await bot.telegram.callApi('getUpdates');
  assert.equal(polled.length, 2);
  const ctx = { botInfo: bot.botInfo, update: polled[0], telegram: { callApi: async () => {} } };
  await handle(ctx, async () => {
    assert.ok(await ctx.intake.claim());
    ctx.intake.queue('q');
    assert.ok(await ctx.intake.reserve('q'));
    assert.equal(await ctx.intake.reserve('q'), false);
    await ctx.intake.identify('session');
    await ctx.intake.launch('session', 'execution');
  });
  batch = [{ update_id: null }];
  await assert.rejects(bot.telegram.callApi('getUpdates'), /Invalid Telegram update ID/);
});

import TelegrafController from 'abort-controller';
import { readIntakeHealth } from '../src/lib/telegram/state/intake-background.mjs';
test('Telegraf cancellation reaches an in-flight request and releases its poll', { timeout: 10000 }, async t => {
  const dir = await fixture(t);
  const store = await openBackgroundIntake(dir);
  t.after(() => store.close());
  const parent = new TelegrafController();
  let cancelled = false;
  const call = (_method, _payload, { signal }) =>
    new Promise((resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => {
          cancelled = true;
          reject(new Error('Cancelled'));
        },
        { once: true }
      );
      parent.abort();
    });
  await assert.rejects(store.poll(10, call, [{}, { signal: parent.signal }]));
  assert.ok(cancelled);
  await store.poll(10, async () => [], [{}]);
  assert.equal((await readIntakeHealth(dir)).polls.length, 1);
});

import { TelegramRateLimitTracker, installTelegramRateLimitTracker } from '../src/lib/telegram/rate-limit.mjs';
test('album cost, per-chat pacing and restart-safe cooldowns stay scoped to the bot and chat', { timeout: 10000 }, async t => {
  const dir = await fixture(t);
  const now = Date.now();
  const clock = () => now;
  let store = await openBackgroundIntake(dir);
  t.after(() => store.close());
  const tracker = new TelegramRateLimitTracker({ now: clock });
  await tracker.restoreCooldowns(store, 10);
  const payload = { chat_id: -12, media: [{}, {}, {}] };
  tracker.recordRequest('sendMediaGroup', payload);
  const snapshot = tracker.getSnapshot(-13);
  assert.equal(snapshot.currentChat.used, 0);
  assert.equal(snapshot.rules.find(r => r.id === 'group').used, 3);
  assert.equal(tracker.planRequest('sendMessage', payload).waitMs, 3000);
  const refusal = { response: { error_code: 429, parameters: { retry_after: 8 } } };
  const client = installTelegramRateLimitTracker(
    {
      callApi: async () => {
        throw refusal;
      },
    },
    { tracker, maxRetries: 0 }
  );
  await assert.rejects(client.callApi('sendMessage', { chat_id: -13 }), error => error === refusal);
  await store.close();
  store = await openBackgroundIntake(dir);
  const fresh = new TelegramRateLimitTracker({ now: clock });
  await fresh.restoreCooldowns(store, 10);
  assert.equal(fresh.planRequest('editMessageText', { chat_id: -13 }).waitMs, 8000);
  assert.equal(fresh.planRequest('sendMessage', { chat_id: -12 }).action, 'send');
  assert.equal(fresh.planRequest('getUpdates').action, 'send');
  assert.deepEqual(await store.cooldowns(11), []);
});

import { createHeartbeat } from '../src/lib/telegram/state/lifecycle.mjs';
import { setTimeout as delay } from 'node:timers/promises';

test('heartbeat measures lag and skips overlapping probes while storage is stalled', { timeout: 5000 }, async t => {
  const pending = Promise.withResolvers();
  const events = [];
  let probes = 0;
  const heartbeat = createHeartbeat({
    logger: { heartbeat: event => events.push(event) },
    intervalMs: 30,
    traceLag: true,
    captureResources: () => {
      probes++;
      return pending.promise;
    },
  });
  heartbeat.start();
  t.after(() => heartbeat.stop());
  for (let tick = 0; tick < 20 && !events.some(event => event.eventLoopDelay); tick++) await delay(30);
  await heartbeat.beat();
  assert.equal(probes, 1);
  assert.ok(events.length >= 2);
  assert.ok(events.some(event => event.eventLoopDelay?.samples > 0));
  pending.resolve({ phase: 'bot_heartbeat' });
  await pending.promise;
  assert.equal(events.at(-1).resources.phase, 'bot_heartbeat');
});

test('default heartbeat collects current process and disk figures asynchronously', async () => {
  let event;
  await createHeartbeat({
    logger: {
      heartbeat: value => {
        event = value;
      },
    },
  }).beat();
  assert.ok(event.resources.memory.processHeapUsedBytes > 0);
  assert.ok(event.resources.disk.totalBytes > 0);
  assert.equal(event.eventLoopDelay, undefined);
});

test('when several clients wake together a direct reply keeps the next slot in update order', { timeout: 5000 }, async () => {
  const { deliveryContext } = await import('../src/lib/telegram/delivery.mjs');
  let time = 10000;
  const tracker = new TelegramRateLimitTracker({ now: () => time });
  const pending = [];
  const sent = [];
  const client = () =>
    installTelegramRateLimitTracker(
      {
        callApi: async (method, payload) => {
          sent.push([method, payload.text, time]);
          return true;
        },
      },
      { tracker, sleep: ms => new Promise(resolve => pending.push({ at: time + ms, resolve })) }
    );
  const chat = { chat_id: -5 };
  tracker.recordRequest('sendMessage', chat);
  const deliver = (updateId, method) => deliveryContext.run({ durable: true, stage: 'response', updateId }, () => client().callApi(method, { ...chat, text: String(updateId) }));
  const done = Promise.all([deliver(1, 'editMessageText'), deliver(3, 'sendMessage'), deliver(2, 'sendMessage')]);
  for (let round = 0; round < 10 && pending.length; round++) {
    time = Math.min(...pending.map(w => w.at));
    for (const w of pending.splice(0))
      if (w.at <= time) w.resolve();
      else pending.push(w);
    await new Promise(resolve => setImmediate(resolve));
  }
  await done;
  assert.deepEqual(sent, [
    ['sendMessage', '2', 11000],
    ['sendMessage', '3', 12000],
    ['editMessageText', '1', 13000],
  ]);
  assert.equal(tracker.waitingReplies.size, 0);
});

test('the original preflight can queue after a long provider reset without reviving a lost launch', async t => {
  let now = 100000;
  const store = await openIntake(await fixture(t), { now: () => now });
  t.after(() => store.close());
  const u = { update_id: 10, message: { ...updates[0].message, text: '/codex https://github.com/o/r/issues/1' } };
  store.capture(10, [u]);
  const receipt = store.begin(10, u);
  assert.ok(receipt.claim());
  now += 3600000;
  assert.deepEqual(store.due(10), []);
  receipt.queue('slow');
  assert.ok(receipt.reserve('slow'));
  receipt.identify('known');
  store.reconcile(10, {});
  receipt.queue('slow');
  assert.equal(receipt.reserve('slow'), false);
});

test('two links on one Telegram update retain independent launch, retry and cancellation receipts across restart', async t => {
  const dir = await fixture(t);
  let store = await openBackgroundIntake(dir);
  t.after(() => store.close());
  const u = { update_id: 11, message: { ...updates[0].message, date: Math.floor(Date.now() / 1000), business_connection_id: 'business', message_thread_id: 7, text: '/codex https://github.com/o/r/issues/1 https://github.com/o/r/issues/2' } };
  await store.capture(10, [u]);
  const receipt = await store.begin(10, u);
  assert.ok(await receipt.claim());
  const forLink = n => receipt.batchTarget('https://github.com/o/r/issues/' + n);
  const first = await forLink(1);
  await first.queue('one');
  const second = await forLink(2);
  await second.queue('two');
  assert.equal(await first.reserve('one'), true);
  await first.identify('session');
  await first.launch('session', 'execution');
  await store.close();
  store = await openBackgroundIntake(dir);
  await store.reconcile(10, { two: { status: 'waiting' } });
  assert.equal(await store.restore(10, 'one'), false);
  const remaining = await store.restore(10, 'two', { chatId: 21, messageThreadId: 7, businessConnectionId: 'business' });
  assert.ok(await remaining.reserve('two'));
  assert.ok(await remaining.backoff({ launchHistory: [], waitingReason: 'retry', nextAttemptAt: 123 }, {}));
  await remaining.finish('cancelled');
  assert.equal(await remaining.reserve('two'), false);
  assert.equal((await store.health()).pending, 0);
});

test('a previous intake lease cannot reserve the replacement queue ticket', async t => {
  let now = 100000;
  const store = await openIntake(await fixture(t), { now: () => now });
  t.after(() => store.close());
  const u = { update_id: 10, message: { ...updates[0].message, text: '/codex https://github.com/o/r/issues/1' } };
  store.capture(10, [u]);
  const prior = store.begin(10, u);
  now += 61000;
  const current = store.begin(10, u);
  assert.ok(current.claim());
  prior.queue('stale');
  current.queue('current');
  assert.equal(prior.reserve('current'), false);
  assert.ok(current.reserve('current'));
});

import { PassThrough } from 'node:stream';
for (const open of [openIntake, openBackgroundIntake]) {
  test(open.name + ' cancels a stalled upload without staging a retry', { timeout: 10000 }, async t => {
    const dir = await fixture(t);
    const store = await open(dir);
    t.after(() => store.close());
    const db = new DatabaseSync(join(dir, 'telegram-intake.sqlite'), { readOnly: true });
    t.after(() => db.close());
    db.exec('PRAGMA busy_timeout=1000');
    const chunks = () => db.prepare('SELECT count(*) AS n FROM upload_chunks').get().n;
    const source = new PassThrough();
    t.after(() => source.destroy());
    const controller = new AbortController();
    const call = t.mock.fn(async () => ({ message_id: 1, chat: { id: 21 } }));
    const pending = store.events.send(10, 42, call, 'sendDocument', { chat_id: 21, document: { source } }, { signal: controller.signal });
    source.write(Buffer.from('first'));
    for (let i = 0; i < 100 && !chunks(); i++) await delay(10);
    assert.equal(chunks(), 1);
    const end = setTimeout(() => source.end(), 1000);
    try {
      controller.abort(new Error('upload cancelled'));
      await assert.rejects(pending, /abort|upload cancelled/i);
      assert.equal(chunks(), 0);
      assert.equal(db.prepare("SELECT count(*) AS n FROM network_operations WHERE service='bot-api'").get().n, 0);
      assert.equal(call.mock.callCount(), 0);
    } finally {
      clearTimeout(end);
    }
  });
}
