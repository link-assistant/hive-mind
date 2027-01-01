// @hive-mind-test-skip
import { registerHooks } from 'node:module';
import { monitor as monitorCapacity } from '../../../src/pressure/monitor.mjs';

// The fake Docker pull must start even in a small container without host
// metrics. Supply only the samples, keeping real reservations and queueing.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '../pressure/monitor.mjs' && context.parentURL?.endsWith('/cli/telegram-bot.mjs')) return { url: import.meta.url, shortCircuit: true };
    return next(specifier, context);
  },
});

export function monitor(options) {
  const collect = async () => ({
    host: 'fixture',
    gaps: [],
    rows: [
      { id: 'root', kind: 'disk', at: Date.now(), free: 50e9, total: 100e9 },
      { id: 'ram', kind: 'memory', at: Date.now(), free: 8e9, total: 16e9 },
    ],
  });
  return monitorCapacity({ ...options, collect });
}
