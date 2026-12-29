// Local diagnostic for the synthetic watchdog test only. Record method names
// and source frames, never arguments, credentials or bot data.
import process from 'node:process';
import { appendFileSync } from 'node:fs';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
if (process.send && process.env.HIVE_HARNESS_BATCHES && process.env.TRACE_TEST_FILE) {
  const write = msg => appendFileSync(process.env.TRACE_TEST_FILE, Math.round(performance.now()) + ' ' + msg + '\n');
  for (const method of ['execSync', 'execFileSync', 'spawnSync']) {
    const original = child[method];
    child[method] = (...args) => {
      write(method + ' ' + new Error().stack.split('\n').slice(2, 6).join(' '));
      try {
        return original(...args);
      } finally {
        write('done ' + method);
      }
    };
  }
  syncBuiltinESMExports();
  const send = process.send.bind(process);
  process.send = (event, ...rest) => {
    if (event?.type === 'batch' || event?.type === 'stall') write(event.type + ' ' + (event.blockedMs ?? event.index));
    return send(event, ...rest);
  };
}
