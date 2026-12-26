// @hive-mind-test-suite default
import test from 'node:test';
import assert from 'node:assert/strict';
import { managedMemory, afterOom, effectiveMemory, ancestorLimits, verifiedLimit, runtimeMemory } from '../src/lib/docker/task-memory.mjs';
import { resolveContainerResourceLimits } from '../src/lib/docker/container-resource-limits.mjs';
import { withTaskMemory } from '../src/lib/prompts/task-memory.mjs';
import { measureRecoveryFreeBytes } from '../src/lib/sessions/kill/resume.disk-retry.mjs';
import { waitForSnapshotDiskHeadroom } from '../src/lib/sessions/kill-recovery-snapshot-guard.mjs';
test('automatic task caps survive serialization and count only distinct confirmed kills', () => {
  let task = managedMemory({}, {});
  const fresh = managedMemory({}, {});
  const capacity = { memoryBytes: 8319238144 };
  assert.equal(resolveContainerResourceLimits(task, capacity).memoryBytes, Math.floor(capacity.memoryBytes * ((Math.sqrt(5) - 1) / 2)));
  assert.equal(afterOom(task, { container: 'c', event: '137' }), task);
  for (let kills = 1; kills <= 9; kills++) {
    task = afterOom(JSON.parse(JSON.stringify(task)), { container: 'c', event: 'oom' + kills, kills });
    assert.equal(task.memoryPolicy.attempt, kills);
    assert.equal(afterOom(task, { container: 'c', event: 'same sample', kills }), task);
  }
  assert.equal(task.memory, '50%');
  assert.equal(fresh.memoryPolicy.attempt, 0);
  for (const override of [{ memory: '25%' }, { memory: '2GiB' }]) {
    const request = managedMemory(override, {});
    assert.equal(afterOom(request, { event: 'oom', main: true, container: 'c' }), request);
  }
  assert.equal(managedMemory({}, { TELEGRAM_CONTAINER_MEMORY: '25%' }).memory, '25%');
  assert.throws(() => managedMemory({}, { TELEGRAM_CONTAINER_MEMORY_FLOOR_PERCENT: 49 }));
});
test('Docker capacity respects a resized engine and ancestor cap, ignoring task leaf', async () => {
  const id = 'a'.repeat(64);
  const bounds = await ancestorLimits(1, id, file => (file === '/proc/1/cgroup' ? '0::/parent/' + id : file === '/sys/fs/cgroup/parent/memory.max' ? '400' : '100'));
  assert.equal(effectiveMemory(1000, 800, ...bounds), 400);
  for (const engine of [1024, 512]) assert.equal(await runtimeMemory('c', 2048, async args => (args[0] === 'info' ? engine : '0 ' + id)), engine);
  await assert.rejects(verifiedLimit('c', 2048, async () => 'max'));
  assert.equal(await verifiedLimit('c', 1048577, async () => '1048576'), 1048576);
});
test('system RAM instruction is refreshed once and reports unavailable headroom', () => {
  const first = withTaskMemory('system', { limitBytes: 2 ** 30, currentBytes: 2 ** 29 }, true);
  assert.match(first, /headroom 0.50 GiB/u);
  const second = withTaskMemory(first, { limitBytes: 2 ** 29 }, true);
  assert.equal(second.match(/Task RAM/g).length, 1);
  assert.match(second, /headroom unknown/u);
});
test('missing Docker disk data cannot be replaced by free temporary storage', async () => {
  const free = await measureRecoveryFreeBytes({ sessionInfo: { isolationBackend: 'docker' }, runner: {}, getFreeMB: () => 999999 });
  assert.equal(free, null);
  assert.equal((await waitForSnapshotDiskHeadroom({ measure: async () => ({ availableBytes: free }), requireKnown: true, waitMs: 0 })).ok, false);
});
