// @hive-mind-test-suite default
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
    await receive(update(100), true);
    assert.equal(store.health().pending, 1);
    store.close();
    time += 10000;
    store = await openIntake(dir, options);
    if (resend) await receive(update(101));
    for (const u of store.due(10)) await receive(u);
    await receive(update(100));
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
