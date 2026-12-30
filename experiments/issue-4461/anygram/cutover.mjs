// Offline comparison against a separately unpacked @link-foundation/anygram.
// Each transport is synthetic. No SDK token, polling, or production journal.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bot } from '@link-foundation/anygram';
import { stdout } from 'node:process';
import { openIntake } from '../../../src/lib/telegram/state/intake.mjs';
import { matchesMessage } from '../../../src/lib/telegram/state/receipt-proof.mjs';
import { receiptText } from '../../../tests/helpers/telegram-receipt.mjs';

const root = join(import.meta.dirname, 'node_modules', '@link-foundation/anygram');
const { name, version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
assert.equal(name, '@link-foundation/anygram');
assert.equal(version, '0.6.1');
const dir = await mkdtemp(join(tmpdir(), 'hive-anygram-'));
const chat = { id: -12, type: 'supergroup' };
const sender = { id: 9, is_bot: true, username: 'fixture_bot' };
const origin = { chat, message_id: 18, message_thread_id: 7, from: { id: 15, is_bot: false }, text: '/codex example', date: 100 };
const update = { update_id: 17, message: origin };
const params = { chat_id: chat.id, message_thread_id: 7, reply_parameters: { message_id: 18 }, text: 'Scheduled' };
const status = { chat, from: sender, message_id: 19, message_thread_id: 7, reply_to_message: origin, text: params.text, date: 101 };
const report = 'a'.repeat(3931) + '\n' + 'b'.repeat(774);
const job = { id: 'job-1' };
const record = { update, result: job, state: 'processed', effects: [{ name: 'schedule', key: job.id, status: 'done', value: job }], replies: [{ method: 'sendMessage', params, value: status }], card: { revision: 1 } };
const snapshot = { version: 1, offset: 18, records: [record] };
const edits = [];
function transport(owner) {
  return async (method, payload) => {
    assert.equal(method, 'editMessageText');
    assert.equal(payload.chat_id, chat.id);
    assert.equal(payload.message_id, status.message_id);
    assert.ok(payload.text.length > 0 && payload.text.length <= 4096);
    edits.push(owner);
    return { ...status, ...receiptText(payload) };
  };
}
const worker = consumer => new Bot(undefined, { api: { callApi: transport(consumer) }, botInfo: sender, durability: { account: 'fixture', backend: 'offline', senderId: 9, consumer, directory: join(dir, 'journal') } }).recovery;
const key = String(update.update_id);
const info = { chatId: chat.id, messageId: 19, messageThreadId: 7, replyToMessageId: 18 };
async function legacy() {
  const store = await openIntake(join(dir, 'hive'));
  try {
    return await store.results.completion(9, transport('hive'), 'session', info, report);
  } finally {
    store.close();
  }
}
try {
  assert.deepEqual(await legacy(), { message_id: 19 });
  assert.deepEqual(await legacy(), { message_id: 19 });
  assert.deepEqual(edits, ['hive']);
  const old = worker('legacy');
  assert.ok(await old.transfer('anygram', 'legacy'));
  for (const patch of [{ chat: { id: 99 } }, { message_thread_id: 8 }, { reply_to_message: { message_id: 22 } }, { from: { id: 22, is_bot: true } }, { text: 'stale' }]) {
    const bad = { ...status, ...patch };
    assert.equal(matchesMessage(bad, params, false, 'sendMessage', sender.id), false);
    const wrong = globalThis.structuredClone(snapshot);
    wrong.records[0].replies[0].value = bad;
    await assert.rejects(old.importWork(wrong, { dryRun: true }), /Invalid imported/);
  }
  assert.deepEqual((await old.importWork(snapshot, { dryRun: true })).insert, [key]);
  assert.equal((await old.health()).receipts.length, 0);
  assert.deepEqual((await old.importWork(snapshot)).insert, [key]);
  const next = worker('anygram');
  assert.ok(await next.updateStatus(key, { revision: 2, text: report, compact: 'Recovered', url: 'https://example.org/job' }));
  assert.deepEqual(edits, ['hive']);
  assert.ok(await old.transfer('legacy', 'anygram'));
  assert.equal(await old.transfer('legacy', 'anygram'), false);
  await old.reconcile();
  assert.deepEqual(edits, ['hive']);
  await next.reconcile();
  assert.deepEqual(edits, ['hive', 'anygram']);
  assert.equal((await next.health()).receipts[0].card.applied, 2);
  assert.equal(await next.updateStatus(key, { revision: 1, text: 'late' }), false);
  assert.ok(await next.updateStatus(key, { revision: 3, text: 'Done', final: true, defer: true }));
  assert.ok(await next.transfer('anygram', 'legacy'));
  await next.reconcile();
  assert.deepEqual(edits, ['hive', 'anygram']);
  const restarted = worker('legacy');
  assert.deepEqual((await restarted.importWork(snapshot)).existing, [key]);
  await restarted.reconcile();
  await restarted.reconcile();
  assert.deepEqual(edits, ['hive', 'anygram', 'legacy']);
  const receipt = (await restarted.health()).receipts[0];
  assert.equal(receipt.card.applied, 3);
  assert.equal(receipt.card.closed, true);
  assert.equal(receipt.replied, true);
  assert.equal(await restarted.updateStatus(key, { revision: 4, text: 'late' }), false);
  await membership();
  stdout.write(`Verified offline Hive status replay, Anygram import, retry, fenced handoff and rollback at ${version}\n`);
} finally {
  await rm(dir, { recursive: true, force: true });
}

// Replay both lookups after a transient membership failure and worker restart.
// A duplicate update is harmless, an adjacent command remains independent.
async function membership() {
  const batch = [957734556, 957734557].map((id, i) => ({ update_id: id, message: { ...origin, message_id: 30 + i, text: '/limits', entities: [{ offset: 0, length: 7, type: 'bot_command' }] } }));
  const sent = [];
  let now = 100000;
  function client(available) {
    const api = {
      callApi: async (method, payload) => {
        assert.equal(method, 'sendMessage');
        const target = payload.reply_parameters?.message_id ?? payload.reply_to_message_id;
        const original = batch.find(u => u.message.message_id === target)?.message;
        assert.ok(original);
        sent.push(target);
        return { ...status, message_id: target + 10, text: payload.text, reply_to_message: original };
      },
    };
    const bot = new Bot(undefined, {
      api,
      botInfo: sender,
      durability: {
        account: 'lookups',
        senderId: 9,
        backend: 'offline',
        directory: join(dir, 'journal'),
        now: () => now,
        random: () => 0,
        sleep: async ms => {
          now += ms;
        },
      },
    });
    bot.command('limits', ctx => {
      if (!available) throw Object.assign(new Error('membership lookup'), { name: 'AbortError' });
      ctx.delivery.result({ ok: true });
      ctx.delivery.reply('Current limits');
    });
    return bot.recovery;
  }
  const first = client(false);
  await first.capture(batch);
  await assert.rejects(first.reconcile(), /membership lookup/);
  assert.equal((await first.health()).pending, 2);
  assert.deepEqual(sent, []);
  now += 60000;
  const replacement = client(true);
  await replacement.capture(batch);
  await replacement.reconcile();
  await replacement.reconcile();
  assert.deepEqual(sent, [30, 31]);
  const rows = (await replacement.health()).receipts;
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.replied));
}
