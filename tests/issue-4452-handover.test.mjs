/** @hive-mind-test-suite default */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { Telegraf } from 'telegraf';
import { launchBotWithRetry } from '../src/lib/telegram/bot-launcher.mjs';
import { installIntake, openIntake, intakeHealth } from '../src/lib/telegram/state/intake.mjs';
import { restoreQueuedTasks, snapshotTasks } from '../src/lib/telegram/state/instance-state.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';

const identity = { id: 10, username: 'test_bot', is_bot: true };
const launch = (bot, beforePolling) => launchBotWithRetry(bot, { dropPendingUpdates: false }, { beforePolling, baseDelayMs: 1, onRetry: () => assert.fail('restore failures must reach the supervisor') });

test('the first poll waits for restoration and a failed restore never starts polling', async () => {
  const bot = new Telegraf('fixture');
  const events = [];
  bot.telegram.callApi = async method => {
    if (method === 'getMe') return identity;
    if (method === 'deleteWebhook') return true;
    assert.equal(method, 'getUpdates');
    events.push('poll');
    bot.stop();
    return [];
  };
  const failure = Object.assign(new Error('restore failed'), { code: 'ECONNRESET' });
  await assert.rejects(
    launch(bot, async () => {
      throw failure;
    }),
    failure
  );
  assert.deepEqual(events, []);
  await launch(bot, async () => {
    assert.equal(bot.botInfo.id, identity.id);
    await setImmediate();
    events.push('restored');
  });
  assert.deepEqual(events, ['restored', 'poll', 'poll']); // Includes Telegraf's final offset sync.
});

test('first command during a quiet handover is accepted once and older backlog stays rejected', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'handover-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = Math.floor(Date.now() / 1000);
  const owner = await openIntake(dir, { now: () => (now - 10) * 1000, startedAt: now - 20 });
  owner.capture(identity.id, []);
  owner.close();
  const bot = new Telegraf('fixture');
  const command = (id, date) => ({ update_id: id, message: { from: { id: 1 }, chat: { id: 1, type: 'private' }, message_id: id, date, text: '/solve https://github.com/o/r/issues/1' } });
  const offsets = [];
  bot.telegram.callApi = async (method, payload) => {
    if (method === 'getMe') return identity;
    if (method === 'deleteWebhook') return true;
    assert.equal(method, 'getUpdates');
    offsets.push(payload.offset);
    bot.stop();
    return payload.limit ? [] : [command(6, now - 30), command(7, now - 5)];
  };
  await installIntake(bot, { dir, startedAt: now, allowed: () => true });
  const handled = [];
  bot.use(ctx => {
    assert.ok(ctx.intake.replay);
    if (ctx.intake.claim()) {
      handled.push(ctx.update.update_id);
      ctx.intake.queue('pending');
    }
  });
  await launch(bot, async () => {});
  await bot.handleUpdate(command(7, now - 5));
  assert.deepEqual(offsets, [0, 8]);
  assert.deepEqual(handled, [7]);
  assert.equal(intakeHealth(dir).checkpoints[0].high, 7);
});

test('a queued retry keeps its actual position across a reordered snapshot', async () => {
  const queue = new SolveQueue({ autoStart: false });
  const successor = new SolveQueue({ autoStart: false });
  for (const id of ['late', 'early']) queue.enqueue({ id, tool: 'codex', createdAt: id === 'early' ? 1000 : 2000, url: 'https://github.com/o/r/issues/' + (id === 'early' ? 1 : 2), args: ['--auto-merge'] });
  const tasks = Object.fromEntries(Object.entries(snapshotTasks({ queue })).reverse());
  await restoreQueuedTasks({ tasks, queue: successor, strict: true });
  assert.deepEqual(
    successor.queue.map(item => item.id),
    ['late', 'early']
  );
});

test('incompatible queue data fails before reconciliation or partial dispatch', async () => {
  const queue = new SolveQueue({ autoStart: false });
  const tasks = { first: { source: 'queue', status: 'queued', url: 'a', args: ['a'] }, broken: { source: 'queue', status: 'queued', url: 'b' } };
  let reconciled = false;
  await assert.rejects(
    restoreQueuedTasks({
      tasks,
      queue,
      strict: true,
      telegram: {
        reconcileReceipts: () => {
          reconciled = true;
        },
      },
    }),
    /Cannot restore queued task/
  );
  assert.equal(queue.queue.length, 0);
  assert.equal(reconciled, false);
});
