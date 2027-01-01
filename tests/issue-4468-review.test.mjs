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
      saved[key] = globalThis.structuredClone(value);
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

function dockerFixture(count = 1) {
  const sessions = Array.from({ length: count }, (_, n) => worker(n + 1));
  const states = new Map(sessions.map(({ sessionInfo }) => [sessionInfo.observedContainerId, 'running']));
  const transitions = [];
  const readDocker = async args => {
    const id = args.at(-1);
    const { sessionName, sessionInfo } = sessions.find(item => item.sessionInfo.observedContainerId === id);
    if (args[0] === 'inspect') return JSON.stringify([id, '/' + sessionName, sessionInfo.executionUuid, new Date(1000).toISOString(), states.get(id)]);
    transitions.push(args[0]);
    states.set(id, args[0] === 'pause' ? 'paused' : 'running');
    return id;
  };
  const pause = async (id, { transition }) => {
    const result = await transition();
    Object.assign(sessions.find(item => item.sessionName === id).sessionInfo, { paused: true, pausedBy: 'capacity' });
    return result;
  };
  return { ...fixture(sessions, { readDocker, pause }), sessions, states, transitions };
}

test('65 live owners survive rotating pending and confirmed events and controller restart', async () => {
  const f = dockerFixture(65);
  await f.start()();
  assert.equal(f.saved.actions.length, 128);
  assert.equal(f.saved.owners.length, 65);
  assert.equal(f.transitions.length, 65);
  let t = f.advance();
  f.options.collect = async () => ({ host: 'test', rows: [pool(40, t)], gaps: [] });
  const tick = f.start();
  let plan;
  for (let i = 0; i < 7; i++) {
    plan = await tick();
    t = f.advance();
  }
  assert.equal(plan.resume, 'task-1');
});

test('emergency retries verified running tasks inside cooldown but never replays an ambiguous pause', async () => {
  const f = dockerFixture();
  const read = f.options.readDocker;
  let fail = true;
  f.options.readDocker = async args => {
    if (args[0] === 'pause' && fail) throw new Error('daemon lost');
    return read(args);
  };
  const tick = f.start();
  await tick();
  assert.equal(f.saved.actions.at(-1).outcome, 'unknown');
  fail = false;
  f.advance();
  await tick();
  assert.deepEqual(f.transitions, ['pause']);
  f.saved.owners[0].outcome = 'pending';
  f.saved.actions = [];
  delete f.sessions[0].sessionInfo.paused;
  delete f.sessions[0].sessionInfo.pausedBy;
  f.advance();
  const plan = await f.start()();
  assert.match(plan.alerts.join(), /ownership/i);
  assert.deepEqual(f.transitions, ['pause']);
  assert.equal(plan.resume, undefined);
});

test('history ENOSPC preserves live owners and an unwritable intent prevents only that dispatch', async () => {
  const f = dockerFixture(2);
  const save = f.options.save;
  f.options.save = async (key, value) => {
    if (key === 'actions' || (key === 'owners' && value.at(-1).id === 'task-1')) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    await save(key, value);
  };
  await f.start()();
  assert.deepEqual(f.transitions, ['pause']);
  assert.equal(f.saved.owners[0].id, 'task-2');
  assert.equal(f.saved.owners[0].outcome, 'confirmed');
});

test('stop or replacement during checkpoint prevents the Docker send', async () => {
  for (const action of ['stop', 'replace']) {
    const f = dockerFixture();
    const save = f.options.save;
    f.options.save = async (key, value) => {
      await save(key, value);
      if (key !== 'owners') return;
      const info = f.sessions[0].sessionInfo;
      if (action === 'stop') info.stopPending = true;
      else info.observedContainerId = 'b'.repeat(64);
    };
    await f.start()();
    assert.deepEqual(f.transitions, []);
  }
});

test('live verification checks freshness, receipts, effect and generation without publishing a new decision', async () => {
  const { livePlan } = await import('../src/pressure/verification.mjs');
  const f = dockerFixture();
  await f.start()();
  const verify = () => livePlan({ ...f.options, sessions: f.sessions });
  const snapshot = JSON.stringify(f.saved);
  const plan = await verify();
  assert.deepEqual(plan.discrepancies, []);
  assert.deepEqual(plan.state.pause, []);
  assert.equal(JSON.stringify(f.saved), snapshot);
  f.saved.current.at = 1;
  f.saved.owners[0].outcome = 'unknown';
  f.states.set(f.saved.owners[0].containerId, 'running');
  const { discrepancies, verified } = await verify();
  assert.equal(verified, false);
  assert.match(discrepancies.join(), /Stale/);
  assert.match(discrepancies.join(), /unconfirmed/);
  assert.match(discrepancies.join(), /observed running/);
  f.sessions[0].sessionInfo.observedContainerId = 'b'.repeat(64);
  assert.match((await verify()).discrepancies.join(), /unmatched pause receipt/);
  assert.deepEqual(f.transitions, ['pause']);
});

test('a reconciled manager unpause supersedes only an earlier pause on the same running generation', async () => {
  const { livePlan } = await import('../src/pressure/verification.mjs');
  const { reconcileDockerPause } = await import('../src/lib/sessions/pause.mjs');
  const f = dockerFixture();
  await f.start()();
  const verify = () => livePlan({ ...f.options, sessions: f.sessions });
  const owner = f.saved.owners[0];
  const info = f.sessions[0].sessionInfo;
  const at = f.advance();
  f.states.set(owner.containerId, 'running');
  reconcileDockerPause(info, 'running', {}, () => new Date(at));
  const plan = await verify();
  assert.deepEqual(plan.discrepancies, []);
  assert.equal(plan.state.recovery.waiting, info.executionUuid);
  for (const timestamp of [owner.at - 1, at + 1]) {
    info.capacityUnpausedAt = new Date(timestamp).toISOString();
    assert.equal((await verify()).verified, false);
  }
  info.capacityUnpausedAt = new Date(at).toISOString();
  owner.started = new Date(2000).toISOString();
  assert.match((await verify()).discrepancies.join(), /generation/);
});

test('capacity status never advertises stale headroom or a recovery selection during a hold', async () => {
  const { describe } = await import('../src/pressure/state.mjs');
  const state = { ...forecast([pool()], [], { now: 60000 }), at: 60000, recovery: { candidates: [{}], next: 'worker' } };
  assert.match(describe(state, true, 75000), /Capacity available/);
  for (const at of [59999, 75001]) {
    assert.match(describe(state, false, at), /fresh/);
    assert.doesNotMatch(describe(state, true, at), /Capacity available|next worker/);
  }
  for (const reports of [[], [{ ...state.reports[0], at: 44999 }]]) {
    assert.match(describe({ ...state, reports }, true, 60000), /fresh/);
  }
  assert.match(describe({ ...state, reports: [], alerts: ['Host unavailable'] }), /Host unavailable/);
  const held = describe(state, true, 60000, true);
  assert.match(held, /Administrator hold/);
  assert.doesNotMatch(held, /Capacity available|next worker/);
});

test('verification rejects a monitor snapshot that expires during Docker inspection', async () => {
  const { livePlan } = await import('../src/pressure/verification.mjs');
  const f = dockerFixture();
  await f.start()();
  f.advance();
  f.advance();
  f.advance();
  const readDocker = async args => {
    const result = await f.options.readDocker(args);
    f.advance();
    return result;
  };
  const result = await livePlan({ ...f.options, sessions: f.sessions, readDocker });
  assert.equal(result.verified, false);
  assert.match(result.discrepancies.join(), /Stale/);
});
