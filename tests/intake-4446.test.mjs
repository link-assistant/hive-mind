// @hive-mind-test-suite default
import { receiptText } from './helpers/telegram-receipt.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installTelegramCommandRouting } from '../src/lib/telegram/messages/telegram-command-routing.mjs';
import { openIntake, installIntake, intakeHealth } from '../src/lib/telegram/state/intake.mjs';
const update = (id, text = '/fix\u200b--update-all-dependencies --auto-merge https://github.com/test/repo') => ({ update_id: id, message: { message_id: id, from: { id: 7 }, chat: { id: 1, type: 'supergroup' }, message_thread_id: 33, date: 100, text } });
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
for (const resend of [false, true])
  test('bare command recovered exactly once after membership failure, resend=' + resend, async t => {
    const dir = directory(t);
    let time = 100000;
    const options = { now: () => time };
    let store = await openIntake(dir, options);
    let route;
    installTelegramCommandRouting(
      {
        use: handler => {
          route = handler;
        },
      },
      {}
    );
    const dispatches = [];
    async function receive(original, fail = false) {
      store.capture(10, [original]);
      const intake = store.begin(10, original);
      if (!intake) return;
      const { message } = original;
      const ctx = {
        intake,
        message,
        chat: message.chat,
        botInfo: { id: 10 },
        update: original,
        telegram: {
          callApi: async () => {
            if (fail) throw new Error('temporary');
            return [];
          },
        },
      };
      await route(ctx, () => {
        dispatches.push(message.message_thread_id);
        intake.queue('id');
      });
    }
    const command = '/fix —update-all-dependencies https://github.com/link-foundation/rust-ai-driven-development-pipeline-template —auto-merge';
    await receive(update(100, command), true);
    assert.equal(store.health().pending, 1);
    store.close();
    time += 25 * 60000;
    store = await openIntake(dir, options);
    if (resend) await receive(update(101, command));
    for (const u of store.due(10)) await receive(u);
    await receive(update(100, command));
    assert.deepEqual(dispatches, [33]);
    assert.equal(store.health().pending, 0);
    assert.equal(statSync(join(dir, 'telegram-intake.sqlite')).mode & 0o777, 0o600);
    assert.doesNotMatch(JSON.stringify(store.health()), /github|auto-merge/);
    store.close();
  });
test('batch persists before getUpdates returns and failed storage prevents confirmation', async t => {
  const dir = directory(t);
  const batch = [update(6, '/codex'), update(2, '/limits'), update(4, '/solve')];
  const bot = { botInfo: { id: 10 }, use() {}, handleUpdate() {}, telegram: { callApi: async () => batch } };
  await installIntake(bot, { dir, startedAt: 90, allowed: () => true });
  await bot.telegram.callApi('getUpdates');
  const health = intakeHealth(dir);
  assert.equal(health.pending, 3);
  assert.equal(health.checkpoints[0].high, 6);
  await assert.rejects(
    bot.telegram.callApi('getUpdates').then(() => {
      batch.push(update(null));
      return bot.telegram.callApi('getUpdates');
    })
  );
});
test('atomic claims and rate-limited outgoing delivery remain independent', async t => {
  const dir = directory(t);
  let time = 100000;
  const store = await openIntake(dir, { now: () => time });
  const u = update(1);
  store.capture(10, [u]);
  const r = store.begin(10, u);
  assert.equal(store.begin(10, u), false);
  assert.equal(r.claim(), true);
  assert.equal(r.claim(), false);
  r.sendLater('sendMessage', { text: 'ok' }, 10000);
  let calls = 0;
  const send = async () => {
    calls++;
    return { message_id: 12 };
  };
  await store.deliver(10, send);
  assert.equal(calls, 0);
  time += 11000;
  await store.deliver(10, send);
  await store.deliver(10, send);
  assert.equal(calls, 1);
  assert.deepEqual(store.due(10), []);
  store.close();
});

import { writeFile, rename } from 'node:fs/promises';
test('rotated logs only reconcile confirmed Telegram receipts, never run quoted commands', async t => {
  const dir = directory(t);
  let store = await openIntake(dir);
  const log = join(dir, 'telegram-bot.log');
  await writeFile(log, 'reply_to_message /solve untrusted\nHandler use(#0) held update 40 in chat 20 (/fix) for 2781 ms\n');
  await store.scan(10, dir);
  assert.equal(store.health().gaps.length, 1);
  assert.deepEqual(store.due(10), []);
  store.close();
  await rename(log, join(dir, 'telegram-bot-2026-01-01.log'));
  await writeFile(log, '2026 INFO  EVENT intake_received {"bot":10,"update":41}\n');
  store = await openIntake(dir);
  await store.scan(10, dir);
  assert.equal(store.health().gaps.length, 2);
  store.capture(10, [update(40), update(41)]);
  await store.scan(10, dir);
  assert.equal(store.health().gaps.length, 0);
  assert.equal(store.due(10).length, 2);
  store.close();
});

test('reconnect retains downtime commands and reconciles resolved queue receipts before restore', async t => {
  const dir = directory(t);
  let time = 99000;
  const options = { now: () => time };
  let store = await openIntake(dir, options);
  store.capture(10, [{ update_id: 5 }]);
  store.close();
  time = 110000;
  store = await openIntake(dir, { ...options, startedAt: 110 });
  const u = update(6, '/codex');
  store.capture(10, [u]);
  const receipt = store.begin(10, u);
  assert.ok(receipt.replay);
  assert.ok(receipt.claim());
  receipt.queue('task');
  store.close();
  store = await openIntake(dir, options);
  store.restore(10, 'task').launch('session');
  assert.equal(store.restore(10, 'task'), false);
  assert.equal(store.restore(11, 'task'), null);
  store.close();
});

test('failed delivery cannot discard a newer queued status and routing honors retry_after', async t => {
  let time = 100000;
  const store = await openIntake(directory(t), { now: () => time });
  const u = update(8, '/limits');
  store.capture(10, [u]);
  store.begin(10, u).defer(50000);
  time += 40000;
  assert.deepEqual(store.due(10), []);
  time += 10000;
  const receipt = store.begin(10, u);
  receipt.claim();
  receipt.sendLater('sendMessage', { text: 'old' }, 0);
  await store.deliver(10, async () => receipt.sendLater('sendMessage', { text: 'latest' }, 0));
  const sent = [];
  await store.deliver(10, async (method, payload) => sent.push(payload.text));
  assert.deepEqual(sent, ['latest']);
  store.close();
});

test('queue snapshot gap replays an unreserved update but never an ambiguous launch', async t => {
  const dir = directory(t);
  let store = await openIntake(dir);
  const original = update(70);
  store.capture(10, [original]);
  const first = store.begin(10, original);
  assert.ok(first.claim());
  first.queue('q70');
  store.close();
  store = await openIntake(dir);
  store.reconcile(10, {});
  const [pending] = store.due(10);
  const second = store.begin(10, pending);
  assert.ok(second.replay);
  assert.equal(second.queueId, 'q70');
  assert.ok(second.claim());
  second.queue('q70');
  const rival = await openIntake(dir);
  const competing = rival.restore(10, 'q70');
  assert.ok(second.reserve('q70'));
  assert.equal(competing.reserve('q70'), false);
  rival.close();
  second.identify('s70');
  store.close();
  store = await openIntake(dir);
  store.reconcile(10, { q70: { source: 'queue', status: 'waiting' } });
  assert.equal(store.restore(10, 'q70'), false);
  assert.deepEqual(store.due(10), []);
  assert.equal(store.health().preview[0].state, 'ambiguous');
  store.close();
});

test('a timed out membership probe cannot claim after lease takeover', async t => {
  let time = 100000;
  const store = await openIntake(directory(t), { now: () => time });
  const u = update(9);
  store.capture(10, [u]);
  const old = store.begin(10, u);
  time += 61000;
  const active = store.begin(10, u);
  assert.equal(old.claim(), false);
  assert.equal(old.defer(), 0);
  assert.equal(active.claim(), true);
  active.queue('nine');
  assert.equal(active.reserve('nine'), true);
  active.identify('known');
  store.reconcile(10, { known: { sessionName: 'known', source: 'session', executionUuid: 'uid' } });
  assert.equal(store.health().pending, 0);
  assert.equal(store.health().recent[0].state, 'launched');
  store.close();
});

test('out of order edits, uncertain launches and stale replies do not recreate work', async t => {
  const store = await openIntake(directory(t));
  const original = update(4, '/solve private');
  store.capture(10, [{ update_id: 5, edited_message: { ...original.message, edit_date: 101 } }, original]);
  assert.equal(store.begin(10, original), false);
  const command = update(6, '/codex private');
  store.capture(10, [command]);
  const r = store.begin(10, command);
  r.claim();
  r.queue('q');
  r.reserve('q');
  const repeat = update(7, '/codex private');
  store.capture(10, [repeat]);
  const duplicate = store.begin(10, repeat);
  assert.equal(duplicate.claim(), false);
  assert.equal(duplicate.duplicate(), 'launching');
  r.launch('known');
  const later = update(8, '/codex private');
  store.capture(10, [later]);
  assert.equal(store.begin(10, later).claim(), true);
  r.sendLater('sendMessage', { text: 'latest' }, 0);
  r.retryReply({ text: 'old' }, 60000);
  r.reply({ text: 'old' });
  assert.equal(store.health().outgoing, 1);
  await store.deliver(10, async () => {
    throw Object.assign(new Error('forbidden'), { response: { error_code: 403 } });
  });
  const health = store.health();
  assert.equal(health.outgoing, 0);
  const trace = health.recent.find(row => row.queue === 'q').trace;
  assert.equal(trace.at(-1).delivery, 'failed');
  assert.ok(trace.some(step => step.state === 'launching'));
  assert.doesNotMatch(JSON.stringify(health), /private|latest/);
  store.close();
});

test('downtime replay spans separate batches and a plain edit suppresses an older command', async t => {
  const dir = directory(t);
  let store = await openIntake(dir, { now: () => 99000 });
  store.capture(10, [{ update_id: 4 }]);
  store.close();
  store = await openIntake(dir, { startedAt: 110, now: () => 110000 });
  t.after(() => store.close());
  store.capture(10, [update(5, '/limits')]);
  store.capture(10, [update(6, '/codex')]);
  assert.deepEqual(
    store
      .due(10)
      .map(u => u.update_id)
      .sort(),
    [5, 6]
  );
  const original = update(7, '/solve');
  store.capture(10, [{ update_id: 8, edited_message: { ...original.message, text: 'withdrawn', edit_date: 109 } }]);
  store.capture(10, [original]);
  assert.equal(store.begin(10, original), false);
  const queued = update(9);
  store.capture(10, [queued]);
  const receipt = store.begin(10, queued);
  receipt.claim();
  receipt.queue('q');
  store.capture(10, [{ update_id: 10, edited_message: { ...queued.message, text: 'withdrawn', edit_date: 110 } }]);
  assert.equal(receipt.reserve('q'), false);
});

test('outgoing batch pauses across restart after Telegram flood control', async t => {
  const dir = directory(t);
  let time = 100000;
  const now = () => time;
  let store = await openIntake(dir, { now });
  const updates = [update(1, '/limits'), update(2, '/queue')];
  store.capture(10, updates);
  assert.equal(store.health().checkpoints[0].unresolvedThroughCheckpoint, 2);
  for (const entry of updates) {
    const receipt = store.begin(10, entry);
    receipt.claim();
    receipt.sendLater('sendMessage', { text: 'delivery' }, 0);
  }
  let sent = 0;
  await store.deliver(10, async () => {
    sent++;
    throw Object.assign(new Error(), { response: { error_code: 429, parameters: { retry_after: 45 } } });
  });
  assert.equal(sent, 1);
  store.close();
  store = await openIntake(dir, { now });
  t.after(() => store.close());
  time += 44000;
  await store.deliver(10, async () => sent++);
  assert.equal(sent, 1);
  time += 1000;
  await store.deliver(10, async () => sent++);
  assert.equal(sent, 3);
  assert.equal(store.health().outgoing, 0);
});

test('a verified retry survives an interrupted snapshot without resetting its budget', async t => {
  const dir = directory(t);
  let store = await openIntake(dir);
  const u = update(310);
  store.capture(10, [u]);
  const r = store.begin(10, u);
  assert.ok(r.claim());
  r.queue('q');
  assert.ok(r.reserve('q'));
  const retry = { launchHistory: ['copy (EIO)'], waitingReason: 'Retry 1/5', nextAttemptAt: Date.now() + 60000 };
  r.backoff(retry);
  store.close();
  store = await openIntake(dir);
  assert.deepEqual(store.restore(10, 'q').retry, retry);
  store.reconcile(10, { q: { source: 'queue', status: 'starting' } });
  const [replay] = store.due(10);
  const recovered = store.begin(10, replay);
  assert.equal(recovered.queueId, 'q');
  assert.deepEqual(recovered.retry, retry);
  assert.ok(recovered.claim());
  const { SolveQueue } = await import('../src/lib/telegram/solve/queue.mjs');
  const q = new SolveQueue({ autoStart: false });
  const item = q.enqueue({ url: 'https://github.com/a/b', args: [], ctx: { intake: recovered } });
  assert.deepEqual(item.launchHistory, retry.launchHistory);
  assert.equal(item.nextAttemptAt, retry.nextAttemptAt);
  assert.equal(item.waitingReason, retry.waitingReason);
  assert.deepEqual(await q.findStartableItems(), []);
  store.close();
});

test('an addressed resend resolves the bare pending card in the same topic after restart', async t => {
  const dir = directory(t);
  const botInfo = { id: 10, username: 'OwnBot' };
  const original = update(30, '/fix —update-all-dependencies test/repo —auto-merge');
  const time = Date.now() - 25 * 60000;
  original.message.date = Math.floor(time / 1000);
  const store = await openIntake(dir, { now: () => time });
  const peer = update(31, '/fix@PeerBot —update-all-dependencies test/repo —auto-merge');
  const different = update(32, '/fix —update-all-dependencies test/repo');
  const solve = update(34, '/codex test/repo —auto-merge');
  const ci = update(35, '/fix —ci-cd test/repo —auto-merge');
  store.capture(10, [original, peer, different, solve, ci], botInfo.username);
  const first = store.begin(10, original);
  first.defer(0, { chat_id: 1, message_thread_id: 33, text: 'Pending' });
  await store.deliver(10, async () => ({ text: 'Pending', chat: { id: 1 }, message_thread_id: 33, message_id: 400 }));
  assert.equal(first.notice(), 400);
  store.close();

  const sent = [];
  let middleware;
  const bot = {
    botInfo,
    use: fn => {
      middleware = fn;
    },
    handleUpdate() {},
    telegram: { callApi: async () => [] },
  };
  await installIntake(bot, { dir, startedAt: original.message.date, allowed: () => true });
  const resend = update(33, '/fix@OWNbot https://github.com/test/repo --update-all-dependencies --auto-merge');
  resend.message.date = Math.floor(Date.now() / 1000);
  const ctx = {
    botInfo,
    update: resend,
    telegram: {
      callApi: async (method, payload) => {
        sent.push({ method, payload });
        return { ...receiptText(payload), chat: { id: 1 }, message_thread_id: 33, message_id: payload.message_id };
      },
    },
  };
  await middleware(ctx, async () => {
    assert.ok(ctx.intake.claim());
    ctx.intake.queue('one');
    await ctx.telegram.callApi('sendMessage', { chat_id: 1, message_thread_id: 33, text: 'Queued' });
  });
  assert.deepEqual(sent, [{ method: 'editMessageText', payload: { chat_id: 1, message_id: 400, text: 'Queued' } }]);
  const restarted = await openIntake(dir);
  t.after(() => restarted.close());
  assert.deepEqual(
    restarted
      .due(10)
      .map(u => u.update_id)
      .sort(),
    [31, 32, 34, 35]
  );
});

test('a failed pending notice survives restart and cannot outlive its routing decision', async t => {
  const dir = directory(t);
  const botInfo = { id: 10 };
  const u = update(50, '/solve test/repo/issues/4');
  const first = await openIntake(dir, { now: () => Date.now() - 10000 });
  first.capture(10, [u]);
  first.begin(10, u).defer();
  first.close();
  let middleware;
  const bot = {
    botInfo,
    use: fn => {
      middleware = fn;
    },
    handleUpdate() {},
    telegram: { callApi: async () => [] },
  };
  await installIntake(bot, { dir, startedAt: 90, allowed: () => true });
  const ctx = {
    botInfo,
    update: u,
    telegram: {
      callApi: async () => {
        throw new Error('offline');
      },
    },
  };
  await middleware(ctx, () => ctx.intake.defer());
  assert.equal(intakeHealth(dir).outgoing, 1);
  let time = Date.now() + 10000;
  const restarted = await openIntake(dir, { now: () => time });
  t.after(() => restarted.close());
  let attempts = 0;
  await restarted.deliver(10, async (method, payload) => {
    attempts++;
    assert.equal(method, 'sendMessage');
    assert.equal(payload.message_thread_id, 33);
    throw Object.assign(new Error('busy'), { response: { error_code: 429, parameters: { retry_after: 45 } } });
  });
  assert.equal(attempts, 1);
  assert.equal(restarted.health().outgoing, 1);
  const resend = update(51, u.message.text);
  restarted.capture(10, [resend]);
  assert.ok(restarted.begin(10, resend).claim());
  time += 50000;
  await restarted.deliver(10, async () => attempts++);
  assert.equal(attempts, 1);
  assert.equal(restarted.health().outgoing, 0);
});

test('restored queue card edits survive Telegram downtime without replaying or touching other messages', async t => {
  const { restoreQueuedTasks } = await import('../src/lib/telegram/state/instance-state.mjs');
  const dir = directory(t);
  const store = await openIntake(dir);
  const u = update(77);
  store.capture(10, [u]);
  const receipt = store.begin(10, u);
  assert.ok(receipt.claim());
  receipt.queue('q');
  store.close();

  const telegram = {
    async callApi() {
      throw Object.assign(new Error('busy'), { response: { error_code: 429, parameters: { retry_after: 45 } } });
    },
    editMessageText(chat, message, text) {
      return this.callApi('editMessageText', { chat_id: chat, message_id: message, text });
    },
  };
  const bot = { botInfo: { id: 10 }, telegram, use() {}, handleUpdate() {} };
  await installIntake(bot, { dir, startedAt: 90, allowed: () => true });
  const queue = { enqueue: item => item };
  const tasks = { q: { source: 'queue', status: 'queued', chatId: 1, messageId: 400, messageThreadId: 33, url: 'https://github.com/test/repo', args: [] } };
  const {
    restored: [item],
  } = await restoreQueuedTasks({ tasks, queue, telegram });
  await assert.rejects(item.ctx.telegram.editMessageText(1, 400, 'Updated'), /busy/);
  await assert.rejects(telegram.editMessageText(1, 401, 'Unrelated'), /busy/);
  assert.equal(intakeHealth(dir).outgoing, 1);
  assert.ok(item.ctx.intake.reserve('q'));
  item.ctx.intake.launch('worker');
  let time = Date.now() + 40000;
  const restarted = await openIntake(dir, { now: () => time });
  t.after(() => restarted.close());
  const sent = [];
  const send = async (method, payload) => sent.push([method, payload]);
  await restarted.deliver(10, send);
  assert.equal(sent.length, 0);
  time += 10000;
  await restarted.deliver(10, send);
  assert.deepEqual(sent, [['editMessageText', { chat_id: 1, message_id: 400, text: 'Updated' }]]);
  assert.equal(restarted.restore(10, 'q'), false);
  assert.deepEqual(restarted.due(10), []);
  assert.equal(restarted.health().recent[0].state, 'launched');
});

const launchUuid = 'fc9d4942-253c-4fd7-bae6-0dc06792d4d8';
test('a receipt links the failed wrapper and replacement execution after restart', async t => {
  const dir = directory(t);
  const store = await openIntake(dir);
  const u = update(513);
  store.capture(10, [u]);
  const intake = store.begin(10, u);
  assert.ok(intake.claim());
  const { SolveQueue } = await import('../src/lib/telegram/solve/queue.mjs');
  let calls = 0;
  const q = new SolveQueue({
    autoStart: false,
    executeCallback: async () => {
      const sessionId = 'worker-' + ++calls;
      intake.identify(sessionId);
      return calls === 1 ? { sessionId, executionUuid: launchUuid, success: false, error: 'SECRET', preparation: { stage: 'gate', code: 'ETIMEDOUT', retryable: true, cleanup: 'verified' } } : { sessionId, success: true, output: 'session: SECRET', executionUuid: '67263ea6-14a0-4d69-9744-010d8161a3d3' };
    },
  });
  q.enqueue({ url: 'https://github.com/a/b', args: [], tool: 'codex', ctx: { intake } });
  const item = q.queues.codex.shift();
  await q.executeItem(item);
  item.nextAttemptAt = 0;
  await q.executeItem(q.queues.codex.shift());
  store.close();
  const [row] = intakeHealth(dir).recent;
  assert.equal(row.execution, '67263ea6-14a0-4d69-9744-010d8161a3d3');
  assert.equal(row.queue, item.id);
  assert.deepEqual(
    row.launches.map(a => [a.state, a.session, a.execution, a.code]),
    [
      ['retry', 'worker-1', launchUuid, 'ETIMEDOUT'],
      ['launched', 'worker-2', row.execution, null],
    ]
  );
  assert.doesNotMatch(JSON.stringify(row), /SECRET/);
});

test('late session snapshot resolves an ambiguous launch once, without replay', async t => {
  const dir = directory(t);
  const store = await openIntake(dir);
  t.after(() => store.close());
  const u = update(25);
  store.capture(10, [u]);
  const r = store.begin(10, u);
  r.claim();
  r.queue('q');
  r.reserve('q');
  r.identify('worker');
  store.reconcile(10, {});
  assert.equal(store.health().preview[0].state, 'ambiguous');
  for (let i = 0; i < 2; i++) store.reconcile(10, { worker: { source: 'session', sessionName: 'worker', executionUuid: launchUuid } });
  assert.deepEqual(store.due(10), []);
  const [row] = store.health().recent;
  assert.equal(row.execution, launchUuid);
  assert.equal(row.launches.length, 1);
});

test('only committed, distinct receipt IDs are logged for polling and webhooks', async t => {
  const dir = directory(t);
  const seen = [];
  const ignored = update(90);
  ignored.message.from.is_bot = true;
  const bot = { botInfo: { id: 10 }, use() {}, handleUpdate() {}, telegram: { callApi: async () => [ignored, update(91)] } };
  await installIntake(bot, { dir, startedAt: 90, allowed: () => true, webhookSecret: 'fixture', logReceipt: (bot, id) => seen.push([bot, id]) });
  await bot.telegram.callApi('getUpdates');
  await bot.telegram.callApi('getUpdates');
  await bot.handleUpdate(update(92), { req: { headers: { 'x-telegram-bot-api-secret-token': 'fixture' } } });
  assert.deepEqual(seen, [
    [10, 91],
    [10, 92],
  ]);
  assert.equal(intakeHealth(dir).pending, 2);
});

import { buildExecuteAndUpdateMessage } from '../src/lib/telegram/messages/telegram-command-execution.mjs';

for (const success of [true, false])
  test('a direct hive launch owns its receipt after acknowledgment, success=' + success, async t => {
    const store = await openIntake(directory(t));
    t.after(() => store.close());
    const request = update(301, '/hive https://github.com/test/repo');
    const session = 'e80e8abb-2143-41f0-b308-90d3f7bd2416';
    const executionUuid = 'c3b63ab6-24ed-4c20-8eb1-55299d135aa0';
    store.capture(10, [request]);
    const intake = store.begin(10, request);
    assert.ok(intake.claim());
    intake.reply(null, 401);
    const ctx = { intake, chat: request.message.chat, message: request.message, telegram: { editMessageText: async () => true } };
    let calls = 0;
    const runner = {
      generateSessionId: () => session,
      executeWithIsolation: async () => {
        calls++;
        assert.equal(store.health().preview[0]?.session, session);
        return success ? { success, executionUuid } : { success, executionUuid, error: 'Timeout', preparation: { stage: 'gate', code: 'ETIMEDOUT' } };
      },
    };
    const execute = buildExecuteAndUpdateMessage({
      resolveIsolation: async () => ({ backend: 'docker', runner }),
      trackSession: () => {},
      untrackSession: () => {},
      formatStartingWorkSessionMessage: () => 'Starting',
      formatExecutingWorkSessionMessage: () => 'Executing',
    });
    const invoke = () => execute(ctx, { chat: ctx.chat, message_id: 401 }, 'hive', ['https://github.com/test/repo'], 'Info', 'docker', 'codex');
    await invoke();
    await invoke();
    assert.equal(calls, 1);
    const [receipt] = store.health().recent;
    assert.equal(receipt.state, success ? 'launched' : 'failed');
    assert.equal(receipt.execution, executionUuid);
    assert.equal(receipt.launches.length, 1);
    if (!success) assert.equal(receipt.launches[0].code, 'ETIMEDOUT');
  });

test('a failed placeholder and a lost result response cannot be replayed by the outbox after restart', async t => {
  const { runLookup } = await import('../src/lib/telegram/progress.mjs');
  const dir = directory(t);
  let middleware;
  const botInfo = { id: 10 };
  await installIntake(
    {
      botInfo,
      use(fn) {
        middleware = fn;
      },
      handleUpdate() {},
      telegram: { callApi: async () => [] },
    },
    { dir, startedAt: 90, allowed: () => true }
  );
  const u = update(78, '/limits');
  const calls = [];
  const telegram = {
    async callApi(method, payload) {
      calls.push([method, payload]);
      throw Object.assign(new Error('lost response'), { code: 'ECONNRESET' });
    },
  };
  const ctx = { botInfo, update: u, message: u.message, chat: u.message.chat, telegram, reply: (text, extra) => telegram.callApi('sendMessage', { chat_id: 1, text, ...extra }) };
  let lookups = 0;
  const handle = () =>
    middleware(ctx, async () => {
      assert.ok(ctx.intake.claim());
      await runLookup(ctx, 'limits', async () => {
        assert.equal(intakeHealth(dir).outgoing, 0);
        lookups++;
        return 'Result';
      });
    });
  await handle();
  await handle();
  assert.equal(calls.length, 2);
  assert.equal(lookups, 1);
  assert.equal(calls[1][1].reply_to_message_id, 78);
  const restarted = await openIntake(dir, { now: () => Date.now() + 120000 });
  t.after(() => restarted.close());
  await restarted.deliver(10, () => calls.push('unexpected'));
  assert.equal(calls.length, 2);
  assert.equal(restarted.health().recent[0].delivery, 'uncertain');
});

test('an outbox send cannot race a second worker or replay a lost acknowledgement', async t => {
  const dir = directory(t);
  let now = 100000;
  const store = await openIntake(dir, { now: () => now });
  t.after(() => store.close());
  const u = update(79);
  store.capture(10, [u]);
  const receipt = store.begin(10, u);
  assert.ok(receipt.claim());
  receipt.sendLater('sendMessage', { text: 'Result' }, 0);
  const other = await openIntake(dir, { now: () => now });
  t.after(() => other.close());
  let calls = 0;
  const send = async () => {
    calls++;
    return { message_id: 12 };
  };
  await store.deliver(10, async () => {
    calls++;
    now += 120000;
    await other.deliver(10, send);
    throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  });
  now += 120000;
  await other.deliver(10, send);
  assert.equal(calls, 1);
  assert.equal(other.health().outgoing, 0);
  assert.equal(other.health().recent[0].delivery, 'uncertain');
});

test('the receipt scanner reports an unsafe file and continues with verified rotated logs', async t => {
  const { symlink } = await import('node:fs/promises');
  const dir = directory(t);
  const store = await openIntake(dir);
  t.after(() => store.close());
  const target = join(dir, 'private-data');
  await writeFile(target, '2026 INFO  EVENT intake_received {"bot":10,"update":40}\n');
  await symlink(target, join(dir, 'telegram-bot.log'));
  await writeFile(join(dir, 'telegram-bot-2026-01-01.log'), '2026 INFO  EVENT intake_received {"bot":10,"update":41}\n');
  await assert.rejects(store.scan(10, dir), error => error.code === 'INCOMPLETE_LOG_SCAN' && !error.message.includes(target));
  assert.equal(store.health().gaps.length, 1);
  assert.deepEqual(store.due(10), []);
  store.capture(10, [update(41)]);
  await assert.rejects(store.scan(10, dir), { code: 'INCOMPLETE_LOG_SCAN' });
  assert.equal(store.health().gaps.length, 0);
});

test('a local queue deferral survives a restart until a cancellation retires the stale edit', async t => {
  const { createTelegramLocalThrottleError } = await import('../src/lib/telegram/rate-limit.mjs');
  const dir = directory(t);
  const store = await openIntake(dir);
  const u = update(808);
  store.capture(10, [u]);
  const receipt = store.begin(10, u);
  receipt.claim();
  receipt.queue('q808');
  store.close();
  const telegram = {
    async callApi() {
      throw createTelegramLocalThrottleError({ method: 'editMessageText', retryAfterMs: 45567 });
    },
  };
  await installIntake({ botInfo: { id: 10 }, telegram, use() {}, handleUpdate() {} }, { dir, startedAt: 90, allowed: () => true });
  const restored = await telegram.restoreReceipt('q808', { messageId: 888, replyToMessageId: 808, chatId: 1, messageThreadId: 33 });
  await assert.rejects(restored.telegram.callApi('editMessageText', { chat_id: 1, message_id: 888, text: 'Waiting' }), { localThrottle: true });
  await telegram.closeIntake();
  assert.equal(intakeHealth(dir).outgoing, 1);
  const reloaded = await openIntake(dir, { now: () => Date.now() + 60000 });
  t.after(() => reloaded.close());
  reloaded.restore(10, 'q808').finish('cancelled');
  let calls = 0;
  await reloaded.deliver(10, async () => calls++);
  assert.equal(calls, 0);
  assert.equal(reloaded.health().outgoing, 0);
  assert.equal(reloaded.restore(10, 'q808'), false);
});
