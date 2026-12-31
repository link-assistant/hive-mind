// @hive-mind-test-suite default,pr-essential
import { receiptText } from './helpers/telegram-receipt.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { controllerStatus } from '../src/lib/telegram/solve/queue-command.mjs';
import { openIntake } from '../src/lib/telegram/state/intake.mjs';
import { runLookup } from '../src/lib/telegram/progress.mjs';
import { createOperations } from '../src/lib/network/operations.mjs';

const interrupted = (code = 'ECONNRESET') => Object.assign(new Error('lost response'), { code });
const message = { message_id: 12, from: { id: 4 }, chat: { id: 88, type: 'supergroup' }, message_thread_id: 39, date: 100, text: '/limits' };
const route = { chat: message.chat, message_thread_id: 39, reply_to_message: { message_id: 12 } };
const update = { message, update_id: 51 };
function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'delivery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function lookup(store, send, work) {
  const receipt = store.begin(9, update);
  assert.ok(receipt.claim());
  const ctx = {
    message,
    chat: message.chat,
    reply: (text, extra) => send('sendMessage', { text, ...extra }),
    intake: {
      ...receipt,
      deliverResult: async (id, text) => {
        assert.ok(await receipt.saveResult(id, text));
        return store.results.deliver(9, send, { id: update.update_id });
      },
    },
  };
  return runLookup(ctx, 'limits', work);
}

test('persist the computed result through a prolonged outage, restart and failed recovery, with one lookup', async t => {
  const dir = folder(t);
  let now = 100000;
  const open = () => openIntake(dir, { now: () => now });
  let store = await open();
  store.capture(9, [update]);
  const calls = [];
  const remote = [];
  let lookups = 0;
  const api = async (method, payload) => {
    calls.push([method, payload]);
    if (calls.length <= 3) throw interrupted('EAI_AGAIN');
    remote.push(payload);
    return { ...receiptText(payload), message_id: 71, ...route };
  };
  assert.equal(
    await lookup(store, api, () => {
      lookups++;
      return 'Saved usage';
    }),
    false
  );
  assert.equal(calls.length, 2);
  assert.equal(store.health().recent[0].state, 'handled');
  assert.equal(store.health().results.length, 1);
  assert.doesNotMatch(JSON.stringify(store.health()), /Saved usage|chat_id/);
  store.close();
  now += 10 * 86400000;
  store = await open();
  assert.deepEqual(store.due(9), []);
  await store.deliver(9, api);
  assert.equal(calls.length, 3);
  store.close();
  const first = await open();
  const second = await open();
  t.after(() => {
    first.close();
    second.close();
  });
  assert.equal(first.results.wake(9), 1);
  await Promise.all([first.deliver(9, api), second.deliver(9, api)]);
  assert.deepEqual(first.health().results, []);
  assert.equal(first.health().recent[0].delivery, 'delivered');
  assert.equal(first.begin(9, update), false);
  assert.equal(lookups, 1);
  assert.deepEqual(remote, [{ chat_id: 88, reply_to_message_id: 12, message_thread_id: 39, text: 'Saved usage', parse_mode: 'Markdown' }]);
  assert.equal(calls.length, 4);
});

test('an accepted edit converges on the same message after a lost receipt and never resends a completed part', async t => {
  const dir = folder(t);
  let now = 100000;
  let store = await openIntake(dir, { now: () => now });
  store.capture(9, [update]);
  const calls = [];
  const remote = new Map();
  const send = async (method, payload) => {
    calls.push(method);
    if (method === 'editMessageText') {
      assert.equal(payload.message_id, 17);
      if (remote.get(17) === payload.text) throw Object.assign(new Error('message is not modified'), { response: { error_code: 400, description: 'message is not modified' } });
      remote.set(17, payload.text);
      throw interrupted();
    }
    const messageId = 17 + remote.size;
    remote.set(messageId, payload.text);
    return { ...receiptText(payload), message_id: messageId, ...route };
  };
  const text = 'a'.repeat(4096) + 'b'.repeat(800);
  assert.equal(await lookup(store, send, () => text), false);
  assert.equal(store.health().recent[0].delivery, 'uncertain');
  store.close();
  now += 120000;
  store = await openIntake(dir, { now: () => now });
  t.after(() => store.close());
  await store.deliver(9, send);
  await store.deliver(9, send);
  assert.equal(store.health().recent[0].delivery, 'delivered');
  assert.equal([...remote.values()].join(''), text);
  assert.deepEqual(calls, ['sendMessage', 'editMessageText', 'editMessageText', 'sendMessage']);
});

test('retry_after survives healthy polls, lost direct acknowledgement remains unresolved and cannot duplicate', async t => {
  let now = 100000;
  const store = await openIntake(folder(t), { now: () => now });
  t.after(() => store.close());
  store.capture(9, [update]);
  let calls = 0;
  const remote = [];
  const send = async (method, payload) => {
    if (++calls === 1) throw interrupted('ENOTFOUND');
    if (calls === 2) throw Object.assign(new Error('slow down'), { response: { error_code: 429, parameters: { retry_after: 120 } } });
    remote.push(payload);
    throw interrupted();
  };
  await lookup(store, send, () => 'Usage');
  now += 100000;
  store.results.wake(9);
  await store.deliver(9, send);
  assert.equal(calls, 2);
  now += 20000;
  await store.deliver(9, send);
  now += 86400000;
  await store.deliver(9, send);
  assert.equal(remote.length, 1);
  assert.equal(store.health().results[0].reason, 'reconcile');
  assert.equal(store.health().recent[0].delivery, 'uncertain');
});

test('an unavailable read releases the handler and reuses its progress ID on recovery', async t => {
  let now = 100000;
  const store = await openIntake(folder(t), { now: () => now });
  t.after(() => store.close());
  store.capture(9, [update]);
  const methods = [];
  const send = async (method, payload) => {
    methods.push(method);
    return { ...receiptText(payload), message_id: payload.message_id || 72, ...route };
  };
  await lookup(store, send, () => {
    throw interrupted();
  });
  assert.equal(store.health().preview[0].reason, 'waiting for connectivity');
  now += 120000;
  assert.deepEqual(store.due(9), [update]);
  assert.ok(await lookup(store, send, () => 'Available'));
  assert.deepEqual(methods, ['sendMessage', 'editMessageText']);
});

test('verify after a crash between acceptance and local commit, resume only absent work and honor cancellation', async t => {
  const file = join(folder(t), 'queue');
  let now = 0;
  let crash = true;
  let db;
  const open = () => {
    db = new DatabaseSync(file);
    const transaction = fn => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    };
    return createOperations({
      db,
      now: () => now,
      transaction,
      onChange() {
        if (crash) throw new Error('crash before receipt commit');
      },
    });
  };
  let queue = open();
  const row = { owner: 'worker', service: 'fixture', operation: 'ordered', part: 0, intent: { expected: 'record' } };
  const remote = new Set();
  let attempts = 0;
  let failProbe = false;
  const adapter = {
    async apply({ part }) {
      attempts++;
      remote.add(part);
      return part;
    },
    async verify({ part }) {
      if (failProbe) throw interrupted();
      return remote.has(part) ? { status: 'confirmed', receipt: { part } } : { status: 'absent' };
    },
  };
  for (let part = 0; part < 4; part++) queue.enqueue({ ...row, part });
  await assert.rejects(queue.run(row, adapter), /crash/);
  db.close();
  crash = false;
  now += 90000;
  queue = open();
  t.after(() => db.close());
  assert.equal(queue.outcome(row).phase, 'claim');
  assert.equal(queue.outcome(row).effect, 'unknown');
  assert.equal(queue.outcome(row).next, 'verify');
  failProbe = true;
  await queue.run(row, adapter);
  assert.equal(queue.get(row).status, 'verify');
  assert.equal(attempts, 1);
  failProbe = false;
  now += 90000;
  await queue.run(row, adapter);
  assert.equal(queue.get(row).status, 'confirmed');
  assert.equal(attempts, 1);
  const next = { ...row, part: 1 };
  await queue.run(next, {
    ...adapter,
    apply: async () => {
      throw interrupted();
    },
  });
  now += 90000;
  await queue.run(next, adapter);
  assert.equal(queue.get(next).status, 'confirmed');
  assert.deepEqual([...remote], [0, 1]);
  assert.equal(attempts, 2);
  assert.ok(queue.cancel({ ...row, part: 2 }));
  await queue.run({ ...row, part: 2 }, adapter);
  assert.equal(attempts, 2);
});

test('retain membership, edit and ambiguous send evidence beyond a day and twenty disconnects', async t => {
  const dir = folder(t);
  let now = 100000;
  const open = () => openIntake(dir, { now: () => now });
  let store = await open();
  const pending = { update_id: 52, message: { ...message, message_id: 13, text: '/queue' } };
  const unknown = { update_id: 53, message: { ...message, message_id: 14, text: '/version' } };
  store.capture(9, [update, pending, unknown]);
  store.begin(9, pending).defer();
  const edit = store.begin(9, update);
  const send = store.begin(9, unknown);
  assert.ok(edit.claim() && send.claim());
  edit.sendLater('editMessageText', { message_id: 91, text: 'edit' }, 0);
  send.sendLater('sendMessage', { text: 'unknown' }, null);
  for (let i = 0; i < 22; i++) {
    now += 86400000;
    await store.deliver(9, async () => {
      throw interrupted();
    });
    assert.equal(store.health().outgoing, 1);
  }
  store.close();
  now += 86400000;
  store = await open();
  t.after(() => store.close());
  assert.deepEqual(store.due(9), [pending]);
  const effects = [];
  await store.deliver(9, async (method, payload) => {
    effects.push([method, payload.message_id]);
    throw Object.assign(new Error('message is not modified'), { response: { error_code: 400 } });
  });
  assert.deepEqual(effects, [['editMessageText', 91]]);
  assert.equal(store.health().uncertain, 1);
  assert.equal(store.health().outgoing, 0);
});

test('session completion keeps a frozen result through monitor restart, and deletion without sending another reply', async t => {
  const dir = folder(t);
  let now = 5000;
  const open = () => openIntake(dir, { now: () => now });
  const info = { chatId: 12, messageId: 19, messageThreadId: 22, replyToMessageId: 18, executionUuid: 'worker-one', startTime: 100 };
  let store = await open();
  const calls = [];
  const send = async (method, payload) => {
    calls.push([method, payload]);
    if (calls.length === 1) throw interrupted('EAI_AGAIN');
    if (method === 'editMessageText') throw Object.assign(new Error('message to edit not found'), { response: { error_code: 400 } });
    return { message_id: 29, chat: { id: 12 }, message_thread_id: 22, reply_to_message: { message_id: 18 } };
  };
  assert.deepEqual(await store.results.completion(9, send, 'task', info, 'original'), { pending: 'ready' });
  assert.equal(store.health().results[0].kind, 'completion');
  assert.match(controllerStatus({}, { deliveries: store.results.summary(9) }), /results pending 1 .*verifying 0 .*blocked 0 .*next check/);
  assert.equal(store.results.summary(10), null);
  assert.deepEqual(await store.results.completion(9, send, 'task', info), { pending: 'ready' });
  store.close();
  now += 100000;
  store = await open();
  t.after(() => store.close());
  await store.deliver(9, send);
  assert.deepEqual(await store.results.completion(9, send, 'task', info, 'later'), { pending: 'blocked' });
  assert.equal(store.results.summary(9).blocked, 1);
  assert.deepEqual(
    calls.map(([method]) => method),
    ['editMessageText', 'editMessageText']
  );
  assert.equal(calls[0][1].message_thread_id, undefined);
  assert.deepEqual(calls[1][1], { chat_id: 12, message_id: 19, text: 'original', parse_mode: 'Markdown' });
});

test('a restart preserves the original write fault, the verification fault and the HTTP retry floor', async t => {
  const path = join(folder(t), 'operations.sqlite');
  let now = 100000;
  const open = () => {
    const db = new DatabaseSync(path);
    return { db, queue: createOperations({ db, transaction: work => work(), now: () => now }) };
  };
  const key = { service: 'bot-api', owner: 9, operation: 'result-51', part: 0 };
  const first = open();
  first.queue.enqueue({ ...key, intent: { text: 'do not copy into diagnostics' } });
  const adapter = {
    apply: () => {
      throw Object.assign(new Error('write interrupted chat_id=34567', { cause: interrupted() }), { code: 'ECONNRESET' });
    },
    verify: () => {
      throw Object.assign(new Error('history offline'), { response: { status: 429, headers: new globalThis.Headers({ 'Retry-After': '60' }) } });
    },
  };
  assert.equal(await first.queue.run(key, adapter), 'verify');
  first.db.close();
  const { db, queue } = open();
  t.after(() => db.close());
  now += 10000;
  assert.equal(await queue.run(key, adapter), 'verify');
  queue.wake('bot-api', 9);
  assert.deepEqual(queue.due('bot-api', 9), []);
  assert.equal(queue.get(key).ready, now + 60000);
  const { original, latest } = queue.failures(key);
  assert.equal(original.stage, 'apply');
  assert.equal(original.attempt, 1);
  assert.match(original.message, /write interrupted.*ECONNRESET.*lost response/);
  assert.equal(latest.stage, 'verify');
  assert.match(latest.message, /history offline/);
  assert.doesNotMatch(JSON.stringify(queue.failures(key)), /34567|do not copy/);
  now += 60000;
  assert.equal(await queue.run(key, { verify: () => ({ status: 'confirmed', receipt: 41 }) }), 'confirmed');
  assert.equal(queue.failures(key).original.message, original.message);
  assert.equal(queue.outcome(key).phase, 'verify');
  assert.equal(queue.outcome(key).effect, 'confirmed');
  assert.equal(queue.outcome(key).next, 'none');
  assert.equal(queue.outcome(key).attempt, 3);
  db.exec('DELETE FROM network_operations');
  assert.equal(queue.failures(key), undefined);
});

test('business route survives queue and session persistence and cannot complete through another connection', async t => {
  const { queueItemToTask, restoreQueuedTasks } = await import('../src/lib/telegram/state/instance-state.mjs');
  const { serializeSessionInfo } = await import('../src/lib/sessions/store.mjs');
  const { createQueueExecuteCallback } = await import('../src/lib/telegram/solve/queue.mjs');
  const store = await openIntake(folder(t), { startedAt: 90 });
  t.after(() => store.close());
  const incoming = { ...update, message: { ...message, business_connection_id: 'branch' } };
  store.capture(9, [incoming]);
  const receipt = store.begin(9, incoming);
  assert.ok(receipt.claim());
  receipt.queue('job');
  const task = queueItemToTask({ status: 'queued', args: ['example'], url: 'example', ctx: { chat: message.chat, message: incoming.message } });
  assert.equal(task.businessConnectionId, 'branch');
  assert.throws(() => store.restore(9, 'job', { ...task, businessConnectionId: 'another' }), /route/);
  const queue = { enqueue: item => item };
  const telegram = { restoreReceipt: (id, item) => store.restore(9, id, item) };
  const { restored } = await restoreQueuedTasks({ tasks: { job: task }, queue, telegram });
  assert.equal(restored[0].ctx.message.business_connection_id, 'branch');
  let info;
  const invoke = createQueueExecuteCallback(
    async () => ({ success: true, output: 'session: task' }),
    (name, tracked) => {
      info = serializeSessionInfo(tracked);
    }
  );
  await invoke(restored[0]);
  assert.equal(info.businessConnectionId, 'branch');
  info.messageId = 13;
  const calls = [];
  const send = async (method, payload) => {
    calls.push(payload);
    return { ...route, message_id: 13, business_connection_id: 'another' };
  };
  const output = [];
  t.mock.method(console, 'log', line => output.push(line));
  assert.deepEqual(await store.results.completion(9, send, 'task', info, 'done'), { pending: 'verify' });
  assert.equal(calls[0].business_connection_id, 'branch');
  assert.match(output.join(' '), /"outcome":"uncertain"/);
  assert.doesNotMatch(output.join(' '), /acknowledged/);
});

test('completion delivery distinguishes attempts at the same timestamp and survives a restart', async t => {
  const dir = folder(t);
  let store = await openIntake(dir);
  const info = { chatId: 12, messageId: 19, executionUuid: 'exec', startTime: 100 };
  const calls = [];
  const send = async (method, payload) => {
    assert.equal(method, 'editMessageText');
    assert.equal(payload.timing, undefined);
    calls.push(payload.text);
    return { text: payload.text, message_id: 19, chat: { id: 12 } };
  };
  for (const launchAttempt of [1, 2, 2]) {
    assert.deepEqual(await store.results.completion(9, send, 'worker', { ...info, launchAttempt }, 'attempt ' + launchAttempt), { message_id: 19 });
    store.close();
    store = await openIntake(dir);
  }
  store.close();
  assert.deepEqual(calls, ['attempt 1', 'attempt 2']);
});

test('opt-in completion timeline links the monitor, queue and API without private payloads', async t => {
  const { installTelegramRateLimitTracker, TelegramRateLimitTracker } = await import('../src/lib/telegram/rate-limit.mjs');
  const saved = process.env.HIVE_MIND_NETWORK_DEBUG;
  t.after(() => {
    if (saved === undefined) delete process.env.HIVE_MIND_NETWORK_DEBUG;
    else process.env.HIVE_MIND_NETWORK_DEBUG = saved;
  });
  const store = await openIntake(folder(t), { now: () => 5000 });
  t.after(() => store.close());
  const telegram = installTelegramRateLimitTracker({ callApi: async (_method, payload) => ({ ...receiptText(payload), message_id: payload.message_id, chat: { id: payload.chat_id } }) }, { tracker: new TelegramRateLimitTracker() });
  const lines = [];
  t.mock.method(console, 'info', (...args) => lines.push(args));
  const info = { chatId: 12345, messageId: 19, startTime: 100, observedAt: 3000, endedAt: new Date(1000).toISOString() };
  const run = key => store.results.completion(9, telegram.callApi, key, info, 'private-message');
  delete process.env.HIVE_MIND_NETWORK_DEBUG;
  await run('old');
  assert.deepEqual(lines, []);
  process.env.HIVE_MIND_NETWORK_DEBUG = '1';
  await run('new');
  const event = label => JSON.parse(lines.find(([name]) => name === label)[1]);
  const queue = event('[completion-queue]');
  const api = event('[telegram-api]');
  assert.deepEqual([queue.endedAt, queue.observedAt, queue.queuedAt, queue.dequeuedAt], [1000, 3000, 5000, 5000]);
  assert.equal(queue.correlation, api.correlation);
  assert.ok(api.admittedAt > 0);
  assert.doesNotMatch(JSON.stringify(lines), /private-message|chat_id|message_id/);
});

test('an obsolete unknown-exit receipt cannot acknowledge the corrected result after restart', async t => {
  const { releaseCompletionLatch, pendingCompletion } = await import('../src/lib/sessions/monitor/launch-state.mjs');
  const { serializeSessionInfo, deserializeSessionInfo } = await import('../src/lib/sessions/store.mjs');
  const store = await openIntake(folder(t));
  t.after(() => store.close());
  const info = { chatId: 12, messageId: 19, executionUuid: 'exec', startTime: new Date(1000), completionDelivery: 'confirmed', completionNotifiedAt: 2000 };
  const calls = [];
  const send = async (_method, payload) => {
    calls.push(payload.text);
    return { text: payload.text, message_id: 19, chat: { id: 12 } };
  };
  const complete = (session, text) => store.results.completion(9, send, 'worker', session, text);
  await complete(info, 'unknown');
  releaseCompletionLatch('worker', info);
  const live = deserializeSessionInfo(serializeSessionInfo(info));
  assert.equal(pendingCompletion(live), false);
  await complete(live, 'verified');
  await complete(live, 'replay');
  assert.deepEqual(calls, ['unknown', 'verified']);
});

test('oversized and Markdown-refused task outcomes only edit the original command reply', async t => {
  const store = await openIntake(folder(t));
  t.after(() => store.close());
  const info = { chatId: 12, messageId: 19, replyToMessageId: 18 };
  const calls = [];
  const send = async (method, payload) => {
    calls.push([method, payload.message_id]);
    assert.ok(payload.text.length <= 4096);
    assert.equal(payload.reply_to_message_id, undefined);
    if (payload.parse_mode) throw Object.assign(new Error("can't parse entities"), { response: { error_code: 400 } });
    return { chat: { id: 12 }, message_id: 19, reply_to_message: { message_id: 18 }, text: payload.text };
  };
  assert.deepEqual(await store.results.completion(9, send, 'long', info, 'a'.repeat(3931) + '\n' + 'b'.repeat(774)), { message_id: 19 });
  assert.deepEqual(await store.results.completion(9, send, 'broken', info, '*unfinished'), { message_id: 19 });
  assert.deepEqual(await store.results.completion(9, send, 'missing', { ...info, messageId: null }, 'result'), { pending: 'missing' });
  assert.deepEqual(calls, Array(3).fill(['editMessageText', 19]));
});

test('Telegram acknowledgement without the complete rendered text and link is insufficient', async () => {
  const { matchesMessage } = await import('../src/lib/telegram/state/receipt-proof.mjs');
  const payload = { chat_id: 12, message_id: 19, text: 'new text' };
  const message = { chat: { id: 12 }, message_id: 19 };
  for (const text of [undefined, 'old text', 'new']) assert.equal(matchesMessage({ ...message, text }, payload, true), false);
  assert.equal(matchesMessage({ ...message, text: 'new text' }, payload, true), true);
  const link = { ...payload, text: '🔎 [PR](https://example.org/1)', parse_mode: 'Markdown' };
  const rendered = { ...message, text: '🔎 PR', entities: [{ type: 'text_link', offset: 3, length: 2, url: 'https://example.org/1' }] };
  assert.equal(matchesMessage(rendered, link, true), true);
  rendered.entities[0].url = 'https://example.org/2';
  assert.equal(matchesMessage(rendered, link, true), false);
});

test('global formatting wrappers never turn a recovery card edit into a continuation send', async () => {
  const { editTaskStatus } = await import('../src/lib/telegram/messages/task-status.mjs');
  const { installTelegramFormattingFallback } = await import('../src/lib/telegram/messages/telegram-safe-reply.mjs');
  const edits = [];
  const telegram = {
    sendMessage: () => assert.fail('continuation'),
    editMessageText: async (chat, id, inline, text, options) => {
      assert.equal(id, 19);
      assert.equal(options.message_thread_id, undefined);
      edits.push(text);
      if (options.parse_mode) throw Object.assign(new Error("can't parse entities"), { response: { error_code: 400 } });
      return { message_id: id, text, message_thread_id: 7, chat: { id: chat } };
    },
  };
  installTelegramFormattingFallback(telegram);
  for (const text of ['*bad', 'Exhausted\n' + '😀'.repeat(2400) + '\n/resume abc']) await editTaskStatus(telegram, 12, 19, undefined, text, { message_thread_id: 7 });
  assert.equal(edits.length, 3);
  assert.ok(edits[2].length <= 4096 && edits[2].isWellFormed());
  assert.match(edits[2], /^Exhausted[\s\S]+\/resume abc$/);
  await assert.rejects(editTaskStatus(telegram, 12, null, undefined, 'status'), /Missing/);
});

test('merge and invitation MarkdownV2 receipts verify escapes, offsets and link destinations', async () => {
  const { matchesMessage } = await import('../src/lib/telegram/state/receipt-proof.mjs');
  const payload = { chat_id: 12, message_id: 19, parse_mode: 'MarkdownV2', text: '🔄 *Merge \\- a\\_b*\n[repo](https://example\\.org/r)\\.' };
  const message = {
    chat: { id: 12 },
    message_id: 19,
    text: '🔄 Merge - a_b\nrepo.',
    entities: [
      { type: 'bold', offset: 3, length: 11 },
      { type: 'text_link', offset: 15, length: 4, url: 'https://example.org/r' },
    ],
  };
  assert.equal(matchesMessage(message, payload, true), true);
  assert.equal(matchesMessage({ ...message, text: payload.text }, payload, true), false);
  assert.equal(matchesMessage({ ...message, entities: message.entities.slice(0, 1) }, payload, true), false);
  assert.equal(matchesMessage(message, { ...payload, text: payload.text.replace('/r)', '/s)') }, true), false);
});

test('a direct recovery edit must return the rendered card before it can be latched', async () => {
  const { editTaskStatus } = await import('../src/lib/telegram/messages/task-status.mjs');
  const card = { message_id: 19, chat: { id: 12 }, text: 'running' };
  const api = { editMessageText: async () => card };
  for (const invalid of [card, { ...card, text: 'don' }, { ...card, text: 'done', message_id: 20 }, true, undefined]) {
    await assert.rejects(editTaskStatus({ editMessageText: async () => invalid }, 12, 19, undefined, 'done'), /receipt/);
  }
  card.text = 'done';
  assert.equal(await editTaskStatus(api, 12, 19, undefined, 'done'), card);
});

for (const command of ['solve', 'fix']) {
  test(command + ' progress uses one verified business card even for a long info block', async () => {
    const { reportSolveProgress, solveProgressLogLine } = await import('../src/lib/cli/solve/progress.mjs');
    const { reportFixProgress, fixProgressLogLine } = await import('../src/lib/cli/fix/progress.mjs');
    const report = command === 'fix' ? reportFixProgress : reportSolveProgress;
    const readTail = async () => (command === 'fix' ? fixProgressLogLine({ phase: 'issue-created' }) : solveProgressLogLine({ phase: 'executing', at: new Date().toISOString() }));
    const sessionInfo = { command, chatId: 12, messageId: 19, replyToMessageId: 18, messageThreadId: 7, businessConnectionId: 'desk', logPath: 'fixture', infoBlock: 'x'.repeat(5000) };
    const calls = [];
    let thread = 8;
    const bot = {
      telegram: {
        editMessageText: async (chat, id, inline, text, options) => {
          calls.push({ chat, id, text, options });
          return { chat: { id: chat }, message_id: id, message_thread_id: thread, business_connection_id: 'desk', reply_to_message: { message_id: 18 }, ...receiptText({ text, ...options }) };
        },
        sendMessage: async () => calls.push('continuation'),
      },
    };
    const tick = () => report({ bot, sessionName: 'session', sessionInfo, readTail });
    assert.equal(await tick(), null, 'wrong topic must leave progress pending');
    thread = 7;
    assert.ok(await tick());
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.id, 19);
      assert.equal(call.options.business_connection_id, 'desk');
      assert.equal(call.options.message_thread_id, undefined);
      assert.ok(call.text.length <= 4096);
    }
  });
}

test('the first queued card cannot split on either long text or the formatting warning', async () => {
  const { admissionProgress } = await import('../src/lib/telegram/solve/admission.mjs');
  const replies = [];
  const ctx = {
    chat: { id: 12 },
    message: { message_id: 18 },
    async reply(text, options) {
      replies.push({ text, options });
      return { message_id: 19, chat: this.chat, reply_to_message: this.message, ...receiptText({ text, ...options }) };
    },
  };
  for (const text of ['*start ' + 'x'.repeat(4080), 'Starting\n' + 'x'.repeat(4800)]) {
    replies.length = 0;
    const result = await admissionProgress(ctx, 'en').queued(text);
    assert.equal(result.message_id, 19);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].options.reply_to_message_id, 18);
    assert.ok(replies[0].text.length <= 4096);
  }
});

test('a failed stop lookup is different from absence and cannot select a replacement queue item', async t => {
  const { registerStartStopCommands } = await import('../src/lib/telegram/commands/telegram-start-stop-command.mjs');
  const url = 'https://github.com/o/r/issues/7';
  const replies = [],
    cancellations = [],
    errors = [];
  const handlers = {};
  const ctx = { chat: { id: 12, type: 'private' }, message: { message_id: 18, text: '/stop ' + url }, from: { id: 1 } };
  let candidate;
  let lookup;
  const queue = {
    findByUrl: () => candidate,
    cancel: id => {
      cancellations.push(id);
      return true;
    },
  };
  t.mock.method(console, 'error', (...args) => errors.push(args.map(String).join(' ')));
  registerStartStopCommands(
    {
      command: (key, fn) => {
        handlers[key] = fn;
      },
      on() {},
    },
    {
      isOldMessage: () => false,
      getSolveQueue: () => queue,
      findRunningSessionByUrl: () => lookup(),
      safeReply: async (_, text) => replies.push(text),
    }
  );
  lookup = async () => {
    throw new Error('Bearer secretLookupToken0000123456789');
  };
  await handlers.stop(ctx);
  assert.match(replies.at(-1), /could not verify/i);
  assert.doesNotMatch(JSON.stringify([errors, replies]), /secretLookupToken/);
  lookup = () => null;
  await handlers.stop(ctx);
  assert.match(replies.at(-1), /No queued or running/);
  candidate = { id: 'a', url };
  lookup = () => {
    candidate = { id: 'b', url };
    return null;
  };
  await handlers.stop(ctx);
  assert.deepEqual(cancellations, []);
  assert.match(replies.at(-1), /changed/i);
});

test('a failed stop acknowledgement cannot strand other matching attempts', async () => {
  const { registerStartStopCommands } = await import('../src/lib/telegram/commands/telegram-start-stop-command.mjs');
  const url = 'https://github.com/o/r';
  const calls = [];
  const handlers = {};
  registerStartStopCommands(
    {
      command: (key, fn) => {
        handlers[key] = fn;
      },
      on() {},
    },
    {
      isOldMessage: () => false,
      getActiveSessions: () => ['one', 'two'].map(sessionName => ({ sessionName, sessionInfo: { url } })),
      safeReply: async (_, text) => {
        if (text.includes('one')) throw new Error('first reply refused');
        await new Promise(resolve => setImmediate(resolve));
        calls.push(text);
        throw new Error('second reply refused');
      },
    }
  );
  const ctx = { chat: { id: 12, type: 'private' }, message: { message_id: 18, text: '/stop ' + url }, from: { id: 1 } };
  await assert.rejects(handlers.stop(ctx), error => error instanceof AggregateError && error.errors.length === 2);
  assert.match(calls[0], /two/);
});

test('only the exact opening task card or its actual formatting fallback can own later edits', async () => {
  const { beginTaskProgress } = await import('../src/lib/telegram/progress.mjs');
  let bound = 0;
  let calls = 0;
  const ctx = {
    chat: { id: 12 },
    message: { message_id: 18 },
    intake: { progressCard: () => bound++ },
    async reply(text, options) {
      calls++;
      if (calls === 2) throw new Error("400: Bad Request: can't parse entities");
      return { message_id: 19, chat: this.chat, reply_to_message: this.message, ...receiptText({ text: calls === 1 ? 'stale' : text, ...options }) };
    },
  };
  assert.equal((await beginTaskProgress(ctx, '*Starting*')).message_id, undefined);
  assert.equal(bound, 0);
  assert.equal((await beginTaskProgress(ctx, '*Starting*')).message_id, 19);
  assert.equal(bound, 1);
  assert.equal(calls, 3);
});

test('a permanent verification denial parks the operation without assuming the write failed', async t => {
  const path = join(folder(t), 'verify-denial.sqlite');
  let now = 100000;
  const open = () => {
    const db = new DatabaseSync(path);
    return { db, queue: createOperations({ db, transaction: work => work(), now: () => now, attemptMs: 5000 }) };
  };
  const key = { service: 'bot-api', owner: 7, operation: 'result-52', part: 0 };
  const first = open();
  t.after(() => {
    if (first.db.isOpen) first.db.close();
  });
  for (const status of [401, 403, 407]) {
    const row = { ...key, operation: 'result-' + status };
    first.queue.enqueue({ ...row, intent: { text: 'private body' } });
    const result = await first.queue.run(row, {
      apply: () => ({ token: 'private receipt' }),
      verify: () => {
        throw Object.assign(new Error('denied'), { response: { status } });
      },
    });
    assert.equal(result, 'blocked');
    const record = first.queue.outcome(row);
    assert.equal(record.provider, 'bot-api');
    assert.equal(record.phase, 'receipt');
    assert.equal(record.effect, 'unknown');
    assert.equal(record.retryable, false);
    assert.equal(record.deadline, now + 5000);
    assert.equal(record.attempt, 1);
    assert.equal(record.next, 'inspect');
    assert.equal(record.status, 'blocked');
    assert.doesNotMatch(JSON.stringify(record), /private/);
  }
  first.db.close();
  now += 86400000;
  const { db, queue } = open();
  t.after(() => db.close());
  assert.equal(queue.wake('bot-api', 7), 0);
  assert.deepEqual(queue.due('bot-api', 7), []);
  assert.equal(queue.outcome({ ...key, operation: 'result-403' }).cause, 'permission');
  db.exec('DELETE FROM network_operations');
  assert.equal(queue.outcome({ ...key, operation: 'result-403' }), undefined);
});

test('cancellation during a write preserves an uncertain effect until verified', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const queue = createOperations({ db, transaction: work => work() });
  const row = { service: 'telegram', owner: 3, operation: 'pending', part: 0 };
  queue.enqueue({ ...row, intent: {} });
  const controller = new globalThis.AbortController();
  const status = await queue.run(
    row,
    {
      apply() {
        assert.equal(queue.outcome(row).phase, 'claim');
        controller.abort();
        throw controller.signal.reason;
      },
    },
    controller.signal
  );
  assert.equal(status, 'verify');
  assert.equal(queue.outcome(row).effect, 'unknown');
  assert.equal(queue.outcome(row).cancellation, 'parent');
  assert.equal(queue.outcome(row).next, 'verify');
  assert.equal(queue.cancel(row), true);
  assert.equal(queue.outcome(row).cancellation, 'operator');
  assert.equal(queue.outcome(row).effect, 'unknown');
  assert.equal(queue.outcome(row).retryable, false);
});
