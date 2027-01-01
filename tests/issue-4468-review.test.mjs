/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { controller, measure } from '../src/pressure/monitor.mjs';
import { validateSample } from '../src/host-metrics/network.mjs';
import { recoveryOrder } from '../src/pressure/recovery.mjs';
import { forecast, GB, policy } from '../src/pressure/policy.mjs';

const pool = (free = 30, at = 60000) => ({ id: 'pool', kind: 'disk', at, free: free * GB, total: 60 * GB, rate: 0 });
const worker = n => ({ sessionName: 'task-' + n, sessionInfo: { executionUuid: 'exec-' + n, observedContainerId: String(n).padStart(64, '0'), isolationBackend: 'docker' } });
function fixture(sessions, overrides = {}) {
  const saved = {};
  let time = 60000;
  const calls = [];
  const options = {
    sessions: () => sessions,
    clock: () => time,
    now: () => time,
    signal: new AbortController().signal,
    stats: async () => new Map(),
    collect: async () => ({ host: 'test', rows: [pool(4, time)], gaps: [] }),
    read: async key => saved[key],
    save: async (key, value) => {
      saved[key] = structuredClone(value);
    },
    pause: async id => {
      calls.push(id);
      return { success: true };
    },
    ...overrides,
  };
  return { calls, saved, start: () => controller(options), advance: () => (time += 5000), options };
}

test('partial physical samples retain independent alarms and close admission', async () => {
  const disk = { id: 'physical', roles: ['image'], totalBytes: 50 * GB, availableBytes: 4 * GB, usedBytes: 46 * GB };
  const memory = { totalBytes: 8 * GB, availableBytes: GB, usedBytes: 7 * GB };
  for (const gap of ['memory', 'disk', 'unreachable']) {
    const readHost = async () => {
      if (gap === 'unreachable') throw new Error('missing legacy snapshot');
      const fields = gap === 'disk' ? { volumes: [], memory } : { volumes: [disk], disk };
      return { remote: {}, snapshot: validateSample({ ...fields, timestamp: Date.now(), version: 1, host: 'test', scope: 'host', sequence: 1, gaps: [gap] }, 'test') };
    };
    const f = fixture([worker(1)], { now: Date.now, collect: sessions => measure(sessions, readHost) });
    const state = await f.start()();
    assert.equal(state.ready, false);
    assert.ok(state.gaps.includes(gap === 'unreachable' ? 'physical host' : 'host.' + gap));
    if (gap === 'memory') {
      assert.ok(state.reports.find(r => r.id === 'host-physical').emergency);
      assert.deepEqual(f.calls, ['task-1']);
    }
    if (gap === 'disk') assert.ok(state.reports.find(r => r.id === 'host-ram').predicted);
  }
});

test('unknown demand cannot outrank a slow measured writer or consume marginal headroom', () => {
  const task = { id: 'unknown', scopes: ['pool'], automatic: true, paused: true };
  const slow = { ...task, id: 'slow', growth: { pool: GB / 100 } };
  const decide = (free, tasks) => forecast([pool(free)], tasks, { now: 60000, stable: true }).resume;
  assert.equal(decide(30, [slow, task]), 'slow');
  assert.equal(decide(23.01, [task]), undefined);
  assert.equal(decide(30, [task]), 'unknown');
});

test('discover stopped mounts, exclude verified non-writers and never charge existing layer bytes as growth', async () => {
  const candidate = worker(1);
  const info = candidate.sessionInfo;
  info.recoveryWait = { notBefore: 60000, attempt: 1 };
  info.containerFilesystemLastBytes = 50 * GB;
  const rows = [{ ...pool(), writers: new Set() }];
  const plan = forecast(rows, [], { now: 60000, stable: true, recovering: true });
  const order = recoveryOrder([candidate], plan, policy(), 60000);
  assert.equal(order.candidates[0].ratio, 0);
  assert.equal(order.next, info.executionUuid);
  const f = fixture([candidate], {
    collect: async sessions => {
      assert.deepEqual(sessions, [candidate]);
      return { rows: [pool()], host: 'test', gaps: [] };
    },
  });
  const state = await f.start()();
  assert.ok(state.recovery.candidates[0].ratio < 1);
  assert.equal(state.demand.length, 0);
});

test('interrupted and paused workers compete for one slot with expiring prior measurements', () => {
  const item = worker(2);
  item.sessionInfo.recoveryWait = { notBefore: 60000, attempt: 1 };
  const previous = { execution: 'exec-2', containerId: item.sessionInfo.observedContainerId, growth: { pool: GB / 100 }, at: 60000 };
  const plan = forecast([pool()], [{ id: 'paused', paused: true, automatic: true, growth: { pool: GB / 10 }, scopes: ['pool'] }], { now: 60000, stable: true });
  assert.equal(recoveryOrder([item], plan, policy(), 60000, [previous]).next, 'exec-2');
  assert.equal(recoveryOrder([item], plan, policy(), 60000, [{ ...previous, measured: { pool: -600000 } }]).next, undefined);
});
