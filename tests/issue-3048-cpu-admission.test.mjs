/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';
import { getLimitCache, resetLimitCache, formatUsageMessage } from '../src/lib/limits/index.mjs';
import { QUEUE_CONFIG } from '../src/lib/queue/config.mjs';
import { cpuProbe } from '../src/lib/resources/resource-probes.mjs';

test('a busy Docker task cannot monopolize another queue via host CPU admission', async t => {
  const previousHost = process.env.DOCKER_HOST;
  process.env.DOCKER_HOST = 'unix:///test/socket';
  t.after(() => {
    if (previousHost === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = previousHost;
  });
  const { cpu } = QUEUE_CONFIG.thresholds;
  const saved = { ...cpu };
  t.after(() => {
    Object.assign(cpu, saved);
    resetLimitCache();
  });
  Object.assign(cpu, { value: 0.65, strategy: 'enqueue' });
  const cache = getLimitCache();
  cache.set('memory', { success: true, memory: { usedRatio: 0.1 } });
  cache.set('disk', { success: true, diskSpace: { usedRatio: 0.1, availableBytes: 100 * 2 ** 30 } });
  const id = 'a'.repeat(64);
  const task = { source: 'docker', tool: 'claude', containerId: id, sessionName: 'training', executionUuid: 'training', isolationBackend: 'docker' };
  const queue = new SolveQueue({ autoStart: false, dockerInventory: async () => ({ items: [task] }), getRunningSessionItems: async () => [] });
  queue.checkApiLimits = async () => ({ ok: true });
  const admit = async (cores, scope = 'host', tool = 'codex') => {
    cache.set('cpu', { success: true, cpuLoad: { cpuCount: 6, usageRatio: 1, scope } });
    queue.sampleTaskCpu = async () =>
      new Map([
        [id, cores],
        ['b'.repeat(64), 6],
      ]);
    return (await queue.canStartCommand({ tool })).canStart;
  };
  assert.equal(await admit(6), true);
  assert.equal(await admit(5.44), true);
  assert.equal(await admit(1), false);
  assert.equal(await admit(undefined), false);
  assert.equal(await admit(6, 'docker'), false);
  assert.equal(await admit(6, 'host', 'claude'), false);
  process.env.DOCKER_HOST = 'tcp://remote.invalid';
  assert.equal(await admit(6), false);
});

test('detailed CPU demand and 60-second stalls are separate from measured usage', async () => {
  let reads = 0;
  const io = { read: async name => ({ '/proc/stat': reads++ ? 'cpu 60 0 0 50 10' : 'cpu 10 0 0 10 0', '/proc/loadavg': '6.7 6.65 6.1', '/proc/pressure/cpu': 'some avg10=13.91 avg60=17.77 avg300=19.43' })[name] };
  const load = await cpuProbe(io, false, 'linux');
  assert.equal(load.usagePercentage, 50);
  assert.equal(load.loadAvg5, 6.65);
  const detailed = formatUsageMessage(null, null, null, load);
  assert.match(detailed, /CPU PSI \(60s\) 17.77%/);
});
