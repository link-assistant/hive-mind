// @hive-mind-test-suite default,pr-essential
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openIntake } from '../src/lib/telegram/state/intake.mjs';
import { trustedArchive } from '../src/lib/telegram/state/archive.mjs';

const update = (id, text = '/limits') => ({ update_id: id, message: { chat: { id: 42, type: 'private' }, message_id: id, date: 100, from: { id: 42 }, text } });
const poll = (store, call) => store.poll(10, call, [{ timeout: 50 }], batch => store.capture(10, batch));
const reset = () => Object.assign(new Error('lost'), { code: 'ECONNRESET' });
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'intake-integrity-'));
  const stores = [];
  t.after(async () => {
    for (const store of stores) store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const state = { dir, time: 100000, now: () => state.time };
  state.open = async (extra = {}) => {
    const store = await openIntake(dir, { now: state.now, startedAt: 90, ...extra });
    stores.push(store);
    return store;
  };
  state.store = await state.open();
  return state;
}

test('handover health requires a successful poll and records an initial outage even without a checkpoint', async t => {
  const state = await fixture(t);
  const { store } = state;
  await assert.rejects(
    poll(store, async () => {
      throw reset();
    }),
    { name: 'FetchError' }
  );
  assert.equal(store.health().polls[0].at, null);
  assert.equal(store.lastPoll(10), null);
  const start = state.time;
  state.time += 25 * 3600000;
  assert.ok(store.health().gaps.length);
  await poll(store, async () => []);
  assert.deepEqual({ ...store.health().intervals[0] }, { start, end: state.time, coverage: 'unknown' });
  const success = state.time;
  assert.equal(store.lastPoll(10), success);
  state.time += 1000;
  const denied = Object.assign(new Error('denied'), { response: { error_code: 401 } });
  await assert.rejects(
    poll(store, async () => {
      throw denied;
    }),
    denied
  );
  assert.equal(store.lastPoll(10), null);
  assert.equal(store.health().polls[0].at, success);
});

test('expired poll failures cannot mark a healthy successor disconnected', async t => {
  const state = await fixture(t);
  const successor = await state.open();
  const pending = Promise.withResolvers();
  const old = poll(state.store, () => pending.promise);
  state.time += 80000;
  await poll(successor, async () => [update(7)]);
  pending.reject(reset());
  await assert.rejects(old, { code: 'POLL_OWNER' });
  assert.equal(successor.health().polls[0].disconnected, null);
  assert.equal(successor.health().polls[0].offset, 8);
  assert.equal(successor.lastPoll(10), state.time);
});

test('a trusted writer checks the original operation, business connection and reply before signing a receipt', async t => {
  const state = await fixture(t);
  const { dir, store, now } = state;
  const path = join(dir, 'key');
  await writeFile(path, randomBytes(32), { mode: 0o600 });
  const archive = trustedArchive({ HIVE_MIND_TELEGRAM_ARCHIVE: dir, HIVE_MIND_TELEGRAM_ARCHIVE_CONSENT: '1', HIVE_MIND_TELEGRAM_ARCHIVE_SCOPES: '10_42_2', HIVE_MIND_TELEGRAM_ARCHIVE_KEY_FILE: path }, now);
  const first = update(9);
  Object.assign(first.message, { business_connection_id: 'business', message_thread_id: 2 });
  store.capture(10, [first]);
  const receipt = store.begin(10, first);
  receipt.claim();
  receipt.beginLookup();
  await receipt.saveResult(null, 'private');
  let sends = 0;
  const lost = async () => {
    sends++;
    throw reset();
  };
  await store.deliver(10, lost);
  const [request] = store.pendingReview(10);
  const message = { text: 'private', message_id: 55, chat: { id: 42 }, from: { id: 10, is_bot: true }, message_thread_id: 2, business_connection_id: 'business', reply_to_message: { message_id: 9 } };
  const prove = (overrides = {}) => ({ unique: true, key: request.key, messages: [{ ...message, ...overrides }] });
  for (const change of [{ business_connection_id: 'other' }, { business_connection_id: undefined }, { reply_to_message: { message_id: 99 } }, { reply_to_message: undefined }, { reply_to_message: { message_id: 9, chat: { id: 43 } } }]) {
    await assert.rejects(
      archive.publishReceipt(request, async () => prove(change)),
      /receipt/
    );
  }
  await assert.rejects(
    archive.publishReceipt({ ...request, operation: 'other' }, async () => prove()),
    /receipt/
  );
  await assert.rejects(
    archive.publishReceipt(request, async query => {
      query.intent.business_connection_id = 'other';
      return prove({ business_connection_id: 'other' });
    }),
    /receipt/
  );
  assert.equal(request.intent.business_connection_id, 'business');
  await archive.publishReceipt(request, async () => prove({ from: { id: 42, is_bot: false }, sender_business_bot: message.from }));
  const restarted = await state.open({ readReceipt: archive.receipt });
  state.time += 60000;
  await restarted.deliver(10, lost);
  assert.deepEqual(restarted.unverified(10), []);
  assert.equal(sends, 1);
});

test('conflicting redeliveries cannot advance the poll cursor or replace the command on dispatch', async t => {
  const { store } = await fixture(t);
  const first = update(1);
  const other = update(1, '/version');
  await assert.rejects(
    poll(store, async () => [first, other]),
    /identity/
  );
  assert.equal(store.health().polls.length, 0);
  assert.equal(store.due(10).length, 0);
  await poll(store, async () => [first, first]);
  assert.throws(() => store.begin(10, other), /identity/);
  assert.ok(store.begin(10, first).claim());
  const plain = update(2, 'hello');
  await poll(store, async () => [plain]);
  await assert.rejects(
    poll(store, async () => [update(3), update(2, 'different')]),
    /identity/
  );
  await assert.rejects(
    poll(store, async () => [{ ...plain, edited_message: plain.message }]),
    /identity/
  );
  assert.equal(store.health().polls[0].offset, 3);
  assert.equal(store.lastPoll(10), null);
  assert.equal(store.due(10).length, 0);
});

test('history rejects two messages sharing an update ID and accepts the corrected page from the same cursor', async t => {
  const { store } = await fixture(t);
  await poll(store, async () => [update(1)]);
  const read = async page => {
    assert.equal(page.after, 0);
    return [update(2), { ...update(3), update_id: 2 }];
  };
  await assert.rejects(
    store.history(10, 'bot', read, () => true),
    /identity/
  );
  assert.equal(store.due(10).length, 1);
  await store.history(
    10,
    'bot',
    async page => {
      assert.equal(page.after, 0);
      return [update(2), update(3)];
    },
    () => true
  );
  assert.equal(store.due(10).length, 3);
});

test('a resend cannot absorb a pending command from another business connection', async t => {
  const { store } = await fixture(t);
  const first = update(1),
    second = update(2);
  first.message.business_connection_id = 'a';
  second.message.business_connection_id = 'b';
  store.capture(10, [first, second]);
  assert.ok(store.begin(10, second).claim());
  assert.ok(store.begin(10, first).claim());
});

for (const [name, response] of [
  ['Telegram throttle', { error_code: 429, parameters: { retry_after: 180 } }],
  ['HTTP outage', { status: 503, headers: { 'Retry-After': '180' } }],
]) {
  test(name + ' holds the poll across shutdown, lease expiry and standby takeover', async t => {
    const state = await fixture(t);
    const start = state.time;
    let calls = 0;
    const call = async () => {
      if (++calls === 1) throw Object.assign(new Error('come back later'), { response });
      return [update(2)];
    };
    await assert.rejects(poll(state.store, call));
    const deferred = { name: 'FetchError', code: 'POLL_BACKOFF' };
    await assert.rejects(
      state.store.poll(10, call, [{ limit: 1 }], () => {}),
      deferred
    );
    state.store.poll.release(10);
    state.time += 80000;
    const standby = await state.open();
    await assert.rejects(poll(standby, call), deferred);
    assert.equal(standby.health().polls[0].retryAt, start + 180000);
    await standby.poll(
      11,
      async () => [],
      [{}],
      () => {}
    );
    state.time = start + 179999;
    await assert.rejects(poll(standby, call), deferred);
    assert.equal(calls, 1);
    state.time++;
    await poll(standby, call);
    assert.equal(calls, 2);
    const row = standby.health().polls.find(item => item.offset === 3);
    assert.equal(row.retryAt, null);
    assert.equal(row.disconnected, null);
  });
}

test('explicit sender and nested reply contradictions remain unverified across restart', async t => {
  const state = await fixture(t);
  const payload = { chat_id: 42, message_thread_id: 12, business_connection_id: 'a', reply_parameters: { message_id: 1 } };
  const owner = { id: 42, is_bot: false };
  const bot = { id: 10, is_bot: true };
  const reply = { message_id: 1, chat: { id: 42 }, message_thread_id: 12, business_connection_id: 'a' };
  const result = { message_id: 5, chat: { id: 42 }, from: owner, sender_business_bot: bot, message_thread_id: 12, business_connection_id: 'a', reply_to_message: reply };
  const changes = [{ sender_business_bot: { ...bot, id: 11 } }, { sender_business_bot: { ...bot, is_bot: false } }, { sender_business_bot: undefined, from: { ...bot, is_bot: false } }, { sender_business_bot: undefined, from: { id: 11 } }, { reply_to_message: { ...reply, message_thread_id: 99 } }, { reply_to_message: { ...reply, business_connection_id: 'b' } }];
  for (const change of changes) {
    await assert.rejects(
      state.store.events.send(10, null, async () => ({ ...result, ...change }), 'sendMessage', payload),
      /unresolved/
    );
  }
  await state.store.events.send(10, null, async () => result, 'sendMessage', payload);
  const restarted = await state.open();
  state.time += 60000;
  let sends = 0;
  await restarted.events.recover(10, async () => sends++);
  assert.equal(sends, 0);
  assert.equal(restarted.unverified(10).length, changes.length);
});
