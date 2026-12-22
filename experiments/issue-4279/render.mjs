// Reproduce the Telegram /limits report with synthetic quota data.
import { mock } from 'node:test';
import { getCachedAntigravityLimits } from '../../src/lib/limits/index.mjs';
import { formatTelegramLimitsMessage } from '../../src/lib/telegram/commands/telegram-limits-command.mjs';

mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-14T08:38:00Z') });
const queue = { formatStatus: async () => 'Queues\ncodex (pending: 0, processing: 1)\nantigravity (pending: 0, processing: 1)' };
const render = limits => formatTelegramLimitsMessage(limits, queue, { locale: 'en' });
const before = await render({ codex: { success: false, failureKind: 'auth' }, antigravity: { success: false, error: 'Please sign in' } });
const antigravity = await getCachedAntigravityLimits(false, {
  env: { HOME: '/hive-fixture/4279' },
  run: async () => ({ stdout: 'Gemini Models\tWeekly Limit Remaining\t24%\t2026-12-17T17:16:24Z\nGemini Models\tFive Hour Limit Remaining\t95%\t2026-12-14T09:38:00Z' }),
});
const codex = { success: true, usage: { allModels: { percentage: 30, resetsAt: '2026-12-19T17:59:36Z' } } };
console.log(JSON.stringify({ before, after: await render({ codex, antigravity }) }));
mock.timers.reset();
