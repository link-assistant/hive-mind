#!/usr/bin/env node
// Independent Bot API receiver. Never loads a solver or dispatches commands.
import { Telegram } from 'telegraf';
import { restoreTelegramCooldowns } from '../lib/telegram/rate-limit.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import { openBackgroundIntake, readIntakeHealth } from '../lib/telegram/state/intake-background.mjs';
import { TELEGRAM_ROUTING_UPDATES } from '../lib/telegram/messages/telegram-command-routing.mjs';
import { protectTelegramClient } from '../lib/telegram/messages/telegram-context-safety.mjs';
import { backoff, networkFailure } from '../lib/network/policy.mjs';

const dir = process.env.HIVE_MIND_STATE_DIR;
if (!dir) throw new Error('Set HIVE_MIND_STATE_DIR to the private intake volume');
if (process.argv.includes('--receipts')) {
  const report = await readIntakeHealth(dir, { receipts: true });
  console.log(JSON.stringify(report));
  if (!report.unverified) process.exitCode = 1;
} else if (process.argv.includes('--health')) {
  const health = await readIntakeHealth(dir);
  console.log(JSON.stringify(health));
  if (!health.polls?.length || health.polls.some(row => row.at == null || row.ageMs > 120000 || row.disconnected != null) || health.gaps.length) process.exitCode = 1;
} else {
  if (!process.env.TELEGRAM_BOT_TOKEN) throw new Error('A bot credential is required');
  const telegram = protectTelegramClient(new Telegram(process.env.TELEGRAM_BOT_TOKEN));
  const call = telegram.callApi.bind(telegram);
  const store = await openBackgroundIntake(dir, { startedAt: Math.floor(Date.now() / 1000), buffered: true });
  const controller = new AbortController();
  const { signal } = controller;
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => controller.abort());
  let bot;
  let bound;
  let failures = 0;
  try {
    while (!signal.aborted) {
      try {
        bot ??= await call('getMe', {}, { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
        if (!bound) await restoreTelegramCooldowns(store, bot.id);
        bound ??= await store.transport(bot.id, { kind: 'telegraf', protocol: 'bot', bot: call });
        await store.poll(bot.id, bound, [{ timeout: 50, allowed_updates: TELEGRAM_ROUTING_UPDATES }, { signal }], undefined, undefined, bot.username);
        failures = 0;
      } catch (error) {
        if (signal.aborted) break;
        const failure = networkFailure(error);
        const standby = error.code === 'POLL_OWNER';
        if (!standby && error.name !== 'FetchError' && !failure.retry && error.name !== 'AbortError') {
          console.error('[intake] Stopped. Check storage and bot access', failure.code);
          process.exitCode = 1;
          break;
        }
        if (failures === 0) console.warn('[intake]', standby ? 'Standby receiver' : failure.code);
        await wait(backoff(++failures, { base: 1000, cap: standby ? 5000 : 30000, after: 1000 * (error.parameters?.retry_after ?? error.response?.parameters?.retry_after ?? 0) }), undefined, { signal }).catch(() => {});
      }
    }
  } finally {
    if (bot) await store.poll.release(bot.id);
    await store.close();
  }
}
