// Use a dedicated test bot and one private chat. See the Telegram runbook.
import process from 'node:process';
import console from 'node:console';
import { createServer } from 'node:http';
import { Telegraf } from 'telegraf';
import { installTelegramContextSafety } from '../src/lib/telegram/messages/telegram-context-safety.mjs';
import { installTelegramCommandRouting, TELEGRAM_ROUTING_UPDATES } from '../src/lib/telegram/messages/telegram-command-routing.mjs';
import { installIntake } from '../src/lib/telegram/state/intake.mjs';

const mode = process.argv[2] ?? 'poll';
const { TELEGRAM_BOT_TOKEN: token, HIVE_MIND_STATE_DIR: dir, TELEGRAM_WEBHOOK_SECRET: webhookSecret, TELEGRAM_EXAMPLE_CHAT: chat } = process.env;
if (!['poll', 'webhook', 'buffered'].includes(mode) || !token || !dir || !chat || (mode === 'webhook' && !webhookSecret)) throw new Error('Check example mode, test bot, chat, state directory and webhook settings');

const allowed = ctx => String(ctx.chat?.id) === chat && ctx.chat.type === 'private';
const bot = installTelegramContextSafety(new Telegraf(token));
const stop = new globalThis.AbortController();
const start = await installIntake(bot, { dir, startedAt: Math.floor(Date.now() / 1000), allowed, webhookSecret, buffered: mode === 'buffered' });
bot.use((ctx, next) => (allowed(ctx) ? next() : ctx.intake?.reject('policy')));
installTelegramCommandRouting(bot, {});
bot.command('hello', ctx => ctx.reply('Received'));
bot.command('confirm', ctx => ctx.requestAcknowledgement('Please acknowledge this message.'));
bot.on('message', ctx => ctx.noReply?.());
bot.catch(() => console.error('Update interrupted. Inspect intake health.'));
let server;
function shutdown() {
  stop.abort();
  if (server) server.close();
  if (mode === 'poll') bot.stop();
}
for (const name of ['SIGINT', 'SIGTERM']) process.once(name, shutdown);
try {
  bot.botInfo = await bot.telegram.getMe();
  start(stop.signal);
  if (mode === 'webhook') {
    // Supply HTTPS and the matching secret at the ingress.
    server = createServer(bot.webhookCallback('/updates', { secretToken: webhookSecret }));
    server.listen(8080, '127.0.0.1');
  } else if (mode === 'poll') await bot.launch({ allowedUpdates: TELEGRAM_ROUTING_UPDATES, dropPendingUpdates: false });
} catch {
  stop.abort();
  console.error('Bot unavailable. Check test credentials and connectivity.');
  process.exitCode = 1;
}
