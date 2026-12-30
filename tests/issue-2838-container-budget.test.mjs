/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withTaskMemory } from '../src/lib/prompts/task-memory.mjs';
import { checkRAM, getResourceSnapshot } from '../src/memory-check.mjs';

const mb = 2 ** 20;
function options(swapMax = 3000 * mb, available = 11000) {
  const logs = [];
  const files = { '/proc/meminfo': 'MemTotal: 12582912 kB\nMemAvailable: ' + available * 1024 + ' kB\nSwapTotal: 4194304 kB\nSwapFree: 4194304 kB\n', '/group/memory.swap.max': String(swapMax), '/group/memory.swap.current': String(50 * mb) };
  return { log: line => logs.push(line), logs, read: async path => files[path], cgroup: { path: '/group', version: 2, limitBytes: 3000 * mb, currentBytes: 2800 * mb } };
}
test('preflight and agent snapshot use the same local ceiling instead of adding host swap', { skip: process.platform !== 'linux' }, async () => {
  const io = options();
  const memory = await checkRAM(256, io);
  assert.equal(memory.availableMB, 200);
  assert.equal(memory.totalAvailable, 200);
  assert.equal(memory.success, false);
  assert.match(io.logs.join(' '), /cgroup/);
  const snapshot = await getResourceSnapshot(io);
  assert.match(snapshot.memory.split('\n')[1], /200 MB.*cgroup/);
  assert.equal((await checkRAM(256, options(150 * mb, 100))).totalAvailable, 200);
});
test('a single refreshed system instruction distinguishes host utilities and nested builds', () => {
  const prompt = withTaskMemory('work', options().cgroup, true);
  assert.match(prompt, /free.*top.*host/);
  assert.match(prompt, /-j 1.*subagents/);
});
test('worker warning is advisory and applies only to a low shared budget', async () => {
  const { workerMemoryWarning } = await import('../src/lib/cli/solve/linux-budget.mjs');
  assert.match(workerMemoryWarning(3135373312, 2), /1.46 GiB.*--concurrency/);
  assert.equal(workerMemoryWarning(4 * 2 ** 30, 2), null);
  assert.equal(workerMemoryWarning(null, 2), null);
});
