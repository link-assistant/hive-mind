/** @hive-mind-test-suite default,pr-essential */
import { receiptText } from './helpers/telegram-receipt.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { Telegraf, Telegram } from 'telegraf';
import { prepareTaskDatabases, mergeTaskDatabases } from '../src/codex-state/forks.mjs';
import { dockerLaunchGate } from '../src/lib/docker/isolation/gate-control.mjs';
import { createHeartbeat } from '../src/lib/telegram/state/lifecycle.mjs';
import { installTelegramCommandRouting } from '../src/lib/telegram/messages/telegram-command-routing.mjs';
import { installIntake } from '../src/lib/telegram/state/intake-client.mjs';
import { runLookup } from '../src/lib/telegram/progress.mjs';

const update = (id, text = '/limits') => ({ update_id: id, message: { date: Math.floor(Date.now() / 1000), from: { id: 7 }, chat: { id: -21, type: 'supergroup' }, message_id: id, message_thread_id: 33, text, entities: [{ type: 'bot_command', offset: 0, length: text.length }] } });
async function until(predicate) {
  for (let tick = 0; tick < 200; tick++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.ok(predicate());
}

test('Dec 29 — stalled merge, detached launcher and membership leave polling, queue and both lookups responsive', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'overlap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sqlite = join(dir, 'sqlite');
  await mkdir(sqlite);
  const file = 'turn_metadata_1.sqlite';
  const host = new DatabaseSync(join(sqlite, file));
  t.after(() => host.close());
  host.exec('CREATE TABLE turns(id INTEGER PRIMARY KEY, label TEXT)');
  const options = { sqlite, sessionId: '00657625', env: {} };
  const work = await prepareTaskDatabases(options);
  const task = new DatabaseSync(join(work, file));
  task.exec("INSERT INTO turns VALUES(1,'fork')");
  task.close();
  const beats = [],
    writes = [],
    lookups = [],
    polls = [],
    stages = [];
  let delivered = 0,
    offline = true,
    queued = 0,
    released = 0,
    batch = [];
  const wait = Promise.withResolvers();
  const started = Promise.withResolvers();
  const ids = [957734556, 957734557];
  const id = 'a'.repeat(64);
  const gate = dockerLaunchGate({
    sessionId: 'c92a292a-b0c9-46e2-8d1d-2050ea4a215e',
    token: 'b'.repeat(32),
    run: async args => {
      if (args[0] === 'inspect') {
        await wait.promise;
        return id + ' running owned';
      }
      if (args[2] === 'ln') released++;
    },
  });
  t.mock.method(Telegram.prototype, 'callApi', async (method, payload) => {
    if (method === 'getUpdates') {
      polls.push(payload.offset);
      return batch;
    }
    if (method.startsWith('getChat')) {
      if (offline) {
        started.resolve();
        await wait.promise;
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      return method === 'getChatAdministrators' ? [] : 1;
    }
    writes.push([method, payload]);
    return { ...receiptText(payload), message_id: payload.message_id || 600 + writes.length, chat: { id: payload.chat_id }, message_thread_id: 33, reply_to_message: { message_id: payload.reply_to_message_id ?? writes[payload.message_id - 601][1].reply_to_message_id } };
  });
  let bot, controller;
  async function boot() {
    bot = new Telegraf('fixture');
    bot.botInfo = { id: 10, username: 'test_bot', is_bot: true };
    const start = await installIntake(bot, { dir, allowed: () => true, startedAt: 0 });
    installTelegramCommandRouting(bot, { identity: { startedAt: 0, getVersion: () => '1.0.0' } });
    bot.command('limits', async ctx => {
      if (
        await runLookup(ctx, 'limits', async () => {
          lookups.push(ctx.update.update_id);
          return 'CPU ' + ctx.update.update_id;
        })
      )
        delivered++;
    });
    bot.command('queue', () => {
      queued++;
    });
    controller = new AbortController();
    start(controller.signal);
  }
  async function stop() {
    controller.abort();
    await bot.telegram.closeIntake();
    bot = null;
  }
  t.after(async () => {
    wait.resolve();
    if (bot) await stop();
  });
  const poll = async (...entries) => {
    batch = entries;
    const result = await bot.telegram.callApi('getUpdates', { offset: 0 });
    await Promise.all(result.map(entry => bot.handleUpdate(entry)));
  };
  await boot();
  const heartbeat = createHeartbeat({ logger: { heartbeat: event => beats.push(event) }, intervalMs: 25, traceLag: true, captureResources: async () => ({}) });
  heartbeat.start();
  t.after(() => heartbeat.stop());
  host.exec('BEGIN IMMEDIATE');
  const merging = mergeTaskDatabases(options);
  const launch = { launchResult: () => undefined, mark: stage => stages.push(stage) };
  const launching = gate.ready(launch).then(() => gate.release(launch));
  try {
    await poll(...ids.map(n => update(n)));
    await started.promise;
    await poll(update(957734558, '/queue@test_bot'));
    await until(() => queued === 1 && beats.some(event => event.eventLoopDelay?.samples > 0));
    assert.equal(polls.length, 2);
    assert.equal(released, 0);
    assert.deepEqual(lookups, []);
    await delay(150);
    wait.resolve();
    const observer = new DatabaseSync(join(dir, 'telegram-intake.sqlite'), { readOnly: true });
    try {
      observer.exec('PRAGMA busy_timeout=200');
      const notices = observer.prepare('SELECT count(*) AS n FROM notices WHERE bot=10');
      await until(() => notices.get().n === 2);
    } finally {
      observer.close();
    }
  } finally {
    wait.resolve();
    host.exec('ROLLBACK');
    assert.deepEqual(await Promise.all([merging, launching]), [true, true]);
  }
  assert.equal(released, 1);
  const maximum = Math.max(...beats.map(event => event.eventLoopDelay?.maxMs ?? 0));
  t.diagnostic('Peak heartbeat delay during settlement ' + maximum.toFixed(1) + ' ms');
  assert.ok(maximum > 0 && maximum < 1000);
  assert.deepEqual(stages, ['container-observed', 'release', 'gate-accepted']);
  assert.equal(host.prepare('SELECT count(*) AS n FROM turns').get().n, 1);
  assert.deepEqual(writes.map(([, p]) => p.reply_to_message_id).sort(), ids);
  await stop();
  // Advance only the two persisted retry deadlines. Preserve the attempt
  // counters, delivery evidence and topic routing from the first worker.
  const db = new DatabaseSync(join(dir, 'telegram-intake.sqlite'));
  try {
    assert.equal(db.prepare("UPDATE receipts SET next=0 WHERE reason='membership unknown'").run().changes, 2);
  } finally {
    db.close();
  }
  offline = false;
  await boot();
  await until(() => delivered === 2);
  assert.equal(await bot.telegram.deliverySummary(), null);
  await poll(...ids.map(n => update(n)));
  await stop();
  assert.deepEqual(lookups.sort(), ids);
  const replies = writes.filter(([, p]) => p.text?.startsWith('CPU '));
  assert.equal(replies.length, 2);
  for (const [method, p] of replies) {
    assert.equal(method, 'editMessageText');
    assert.equal(p.text, 'CPU ' + writes[p.message_id - 601][1].reply_to_message_id);
  }
});
