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

for (const version of [1, 2]) {
  test('nested cgroup v' + version + ' separates inherited capacity, sibling pressure and local OOM counters', async () => {
    const { readCgroupMemory } = await import('../src/lib/cli/solve/resource-diagnostics.mjs');
    const root = version === 2 ? '/sys/fs/cgroup' : '/sys/fs/cgroup/memory';
    const files = { '/proc/self/cgroup': (version === 2 ? '0::' : '5:cpu,memory:') + '/jobs/task/agent\n' };
    for (const [path, limit, current] of [
      ['/jobs/task/agent', null, 32],
      ['/jobs/task', 2048, 128],
      ['/jobs', 4096, 3968],
    ]) {
      const prefix = root + path + '/memory.';
      files[prefix + (version === 2 ? 'max' : 'limit_in_bytes')] = limit ? String(limit * mb) : version === 2 ? 'max' : '9223372036854771712';
      files[prefix + (version === 2 ? 'current' : 'usage_in_bytes')] = String(current * mb);
      files[prefix + (version === 2 ? 'events' : 'oom_control')] = 'oom_kill ' + (path === '/jobs' ? 3 : 0);
    }
    const sample = () =>
      readCgroupMemory(file => {
        if (!(file in files)) throw new Error('unavailable');
        return files[file];
      }, 'linux');
    const group = sample();
    assert.equal(group.oomKills, 0);
    assert.equal(group.limitBytes, null);
    const prompt = withTaskMemory('work', group, true);
    assert.match(prompt, /RAM limit 2.00 GiB.*Current headroom 0.13 GiB/);
    const { linuxBudget } = await import('../src/lib/cli/solve/linux-budget.mjs');
    const budget = await linuxBudget({ ...options(), cgroup: group });
    assert.equal(budget.totalMB, 2048);
    assert.equal(budget.availableMB, 128);
    assert.equal(budget.swapAvailableMB, 0);
    const { buildCodexMemoryBudgetPrompt } = await import('../src/lib/agents/codex/runtime/process-exit.mjs');
    assert.match(buildCodexMemoryBudgetPrompt(group), /headroom is 0\.13 GiB/);
    for (const file of Object.keys(files)) if (file.includes('/agent/')) delete files[file];
    files[root + '/jobs/task/memory.' + (version === 2 ? 'events' : 'oom_control')] = 'oom_kill 2';
    assert.equal(sample().oomKills, null);
    delete files[root + '/jobs/memory.' + (version === 2 ? 'current' : 'usage_in_bytes')];
    assert.match(withTaskMemory(prompt, sample(), true), /Current headroom unknown/);
    await assert.rejects(linuxBudget({ ...options(), cgroup: sample() }), /usage unknown/);
  });
}
