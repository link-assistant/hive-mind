/* global AbortController, AbortSignal, clearTimeout, console, process, setTimeout */
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { $ } from 'command-stream';
import { probeCommand } from '../../src/lib/runtime/probe-deadline.mjs';

const baseline = process.stdin.listenerCount('data');
const raw = process.stdin.isRaw;
const timer = setTimeout(() => {
  console.error('pending', { listeners: process.stdin.listenerCount('data') - baseline, raw: process.stdin.isRaw });
  process.exit(1);
}, 3500);
if (process.argv.includes('--upstream')) {
  // Exercise the installed dependency directly, without the caller's
  // stdin override or observation deadline.
  for (const mode of ['timeout', 'abort', 'kill', 'timeout', 'normal']) {
    const controller = new AbortController();
    const signal = mode === 'timeout' ? AbortSignal.timeout(200) : controller.signal;
    const cmd = $({ signal, mirror: false })`/bin/sh -c ${mode === 'normal' ? 'echo done' : 'echo ready; exec /bin/sleep 2'}`;
    if (mode === 'abort' || mode === 'kill') {
      await cmd.streams.stdout;
      await delay(30);
      if (mode === 'abort') controller.abort();
      else cmd.kill();
    }
    const result = await cmd;
    assert.equal(result.code, mode === 'normal' ? 0 : 143);
    assert.ok(cmd.pid > 0);
    for (let n = 0; n < 20; n++) {
      try {
        process.kill(cmd.pid, 0);
      } catch (error) {
        assert.equal(error.code, 'ESRCH');
        break;
      }
      await delay(10);
    }
    assert.throws(() => process.kill(cmd.pid, 0), { code: 'ESRCH' });
    assert.equal(process.stdin.listenerCount('data'), baseline);
    assert.equal(process.stdin.isRaw, raw);
  }
} else {
  for (let n = 0; n < 3; n++) {
    const run = probeCommand($, { mirror: false, signal: AbortSignal.timeout(100) });
    await assert.rejects(run`/bin/sleep 2`, { name: 'TimeoutError' });
  }
  const controller = new AbortController();
  const slow = probeCommand($, { mirror: false, signal: controller.signal })`/bin/sh -c ${'echo ready; exec /bin/sleep 2'}`;
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(slow, { name: 'AbortError' });
  assert.equal((await probeCommand($, { mirror: false })`/bin/echo ok`).code, 0);
}
assert.equal(process.stdin.listenerCount('data'), baseline);
assert.equal(process.stdin.isRaw, raw);
clearTimeout(timer);
console.log('settled ' + Boolean(process.stdin.isTTY));
