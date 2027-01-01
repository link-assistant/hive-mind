// Offline replay through Telegraf's actual client and the installed middleware.
import process from 'node:process';
import console from 'node:console';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Telegram, Telegraf } from 'telegraf';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installTelegramCommandRouting } from '../src/lib/telegram/messages/telegram-command-routing.mjs';
import { installTelegramContextSafety } from '../src/lib/telegram/messages/telegram-context-safety.mjs';
import { TelegramRateLimitTracker } from '../src/lib/telegram/rate-limit.mjs';
import { installIntake, intakeHealth } from '../src/lib/telegram/state/intake.mjs';
import { runLookup } from '../src/lib/telegram/progress.mjs';
import { setImmediate } from 'node:timers/promises';

test('a recovered poll delivers a saved limits response without repeating its command', { timeout: 4500 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bot-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // The real publication sanitizer also looks for local GitHub credentials.
  // A host gh auth token lookup can outlast the entire poll recovery deadline.
  for (const key of ['HIVE_MIND_LOG_DIR', 'GH_CONFIG_DIR', 'PATH']) {
    const previous = process.env[key];
    process.env[key] = dir;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const logs = [];
  t.mock.method(console, 'log', line => {
    if (line.startsWith('[telegram-delivery] ')) logs.push(JSON.parse(line.slice(line.indexOf('{'))));
  });
  const sent = Promise.withResolvers();
  const chat = { id: -80, type: 'supergroup' };
  const text = '/limits@test_bot';
  const command = { update_id: 99, message: { message_id: 11, message_thread_id: 15, text, date: 100, from: { id: 7 }, chat, entities: [{ type: 'bot_command', offset: 0, length: text.length }] } };
  let updates = [command];
  let offline = true;
  let lookups = 0;
  // Model a one-second transport attempt on the rate limiter's clock.
  // Otherwise two real chat pacing waits consume almost half the replay
  // deadline before the replacement bot even starts. Keep the intake,
  // delivery deadlines and the five-second polling tick on real time.
  let pacingTime = Date.now();
  const attempts = [];
  const accepted = [];
  t.mock.method(Telegram.prototype, 'callApi', async (method, payload) => {
    if (method === 'getUpdates') return updates;
    pacingTime += 1000;
    attempts.push([method, payload.text]);
    if (offline) throw Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { name: 'FetchError', code: 'ECONNRESET' });
    accepted.push(payload);
    sent.resolve();
    return { message_id: 23, text: payload.text, chat, message_thread_id: 15, reply_to_message: { message_id: 11 } };
  });
  async function boot() {
    const bot = new Telegraf('fixture');
    bot.botInfo = { id: 3, username: 'test_bot', is_bot: true };
    installTelegramContextSafety(bot, { tracker: new TelegramRateLimitTracker({ now: () => pacingTime }) });
    const start = await installIntake(bot, { dir, startedAt: 90, allowed: () => true });
    installTelegramCommandRouting(bot, { stateDir: dir });
    bot.command('limits', ctx =>
      runLookup(ctx, 'limits', async () => {
        lookups++;
        return 'Saved usage';
      })
    );
    return { bot, start };
  }
  const { bot } = await boot();
  const [update] = await bot.telegram.callApi('getUpdates', {});
  await bot.handleUpdate(update);
  assert.equal(lookups, 1);
  assert.equal(intakeHealth(dir).results[0]?.status, 'ready');
  assert.equal(attempts.length, 3);
  const replacement = await boot();
  const stop = new globalThis.AbortController();
  t.after(() => stop.abort());
  updates = [];
  offline = false;
  replacement.start(stop.signal);
  // Signal recovery while the first scan is still running. Delivery must
  // happen before the periodic five-second tick, even on a quiet chat.
  await replacement.bot.telegram.callApi('getUpdates', {});
  await sent.promise;
  await setImmediate();
  await replacement.bot.handleUpdate(command);
  assert.equal(lookups, 1);
  assert.deepEqual(accepted, [{ chat_id: -80, reply_to_message_id: 11, message_thread_id: 15, text: 'Saved usage', parse_mode: 'Markdown' }]);
  assert.equal(intakeHealth(dir).results.length, 0);
  const outcomes = logs.filter(event => event.stage === 'result');
  assert.deepEqual(
    outcomes.map(({ attempt, outcome }) => [attempt, outcome]),
    [
      [1, 'unsent'],
      [2, 'acknowledged'],
    ]
  );
  assert.ok(outcomes[0].correlation);
  assert.equal(outcomes[0].correlation, outcomes[1].correlation);
});
