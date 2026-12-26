import assert from 'node:assert/strict';
import { $ } from 'command-stream';
import { probeCommand } from '../../src/lib/runtime/probe-deadline.mjs';

const baseline = process.stdin.listenerCount('data');
const raw = process.stdin.isRaw;
const timer = setTimeout(() => {
  console.error('pending', { listeners: process.stdin.listenerCount('data') - baseline, raw: process.stdin.isRaw });
  process.exit(1);
}, 3500);
if (process.argv.includes('--upstream')) {
  await $({ signal: AbortSignal.timeout(100), mirror: false })`/bin/sleep 2`;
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
