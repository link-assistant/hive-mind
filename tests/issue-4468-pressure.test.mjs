/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forecast, GB, policy, trend } from '../src/pressure/policy.mjs';
import { change, scopeMounts } from '../src/pressure/docker.mjs';
import { controller } from '../src/pressure/monitor.mjs';
import { barrier, saveState, withCapacity } from '../src/pressure/state.mjs';

const now = 60000;
const row = (free, rate = 0, id = 'host') => ({ at: now, id, free: free * GB, total: 460 * GB, rate: rate * GB, kind: 'disk' });
const task = (id, rate, key = 'host') => ({ id, scopes: [key], growth: { [key]: rate * GB } });
const tasks = [task('fast', 0.8), task('slow', 0.03)];
const decide = (disk, work = tasks, options = {}) => forecast([disk], work, { now, ...options });

test('net depletion is counted once, sustained writers first, recompute after each pause', () => {
  const plan = decide(row(16, 0.83));
  assert.ok(Math.abs(plan.reports[0].minutes - 7.229) < 0.01);
  assert.deepEqual(plan.pause, ['fast']);
  assert.equal(plan.reports[0].remaining, 0.03 * GB);
  assert.equal(plan.ready, false);
  assert.deepEqual(decide(row(9, 0.83)).pause, ['fast']);
  assert.deepEqual(decide(row(22, 1.3), [task('a', 1.3)]).pause, ['a']);
  assert.deepEqual(decide(row(16, 0.83), tasks, { config: policy({ HIVE_MIND_PRESSURE_MODE: 'emergency' }) }).pause, []);
  assert.deepEqual(
    decide(
      row(11, 0.3),
      ['a', 'b', 'c'].map(id => task(id, 0.1))
    ).pause,
    ['a', 'b', 'c']
  );
  assert.equal(decide(row(16, 0.83), []).alerts.length, 1);
  assert.equal(decide(row(11, 0)).pause.length, 0);
});
test('independent pools, inode pressure, exact floors, stale or inconsistent samples and sudden burst', () => {
  const other = task('elsewhere', 1, 'other');
  const plan = forecast([row(4), row(42, 0, 'other')], [...tasks, other], { now });
  assert.deepEqual(plan.pause, ['fast', 'slow']);
  assert.equal(decide(row(5)).reports[0].emergency, false);
  assert.equal(decide(row(10)).reports[0].emergency, false);
  assert.equal(decide(row(5.1, 0.5)).reports[0].emergency, true);
  assert.equal(decide({ ...row(30), files: 10000, freeFiles: 0 }).reports[0].emergency, true);
  assert.equal(decide({ ...row(21), peak: 17 * GB }).reports[0].emergency, true);
  for (const bad of [{ free: NaN }, { free: -1 }, { at: 1 }, { at: now + 1 }, { total: 10 }]) {
    const check = decide({ ...row(30), ...bad });
    assert.equal(check.ready, false);
    assert.deepEqual(check.pause, []);
  }
  assert.throws(() => policy({ HIVE_MIND_PRESSURE_WARN_GB: '4' }));
});
test('one automatic unpause only after stable relief, with no assumed RAM release', () => {
  const paused = [...tasks.map(t => ({ ...t, paused: true, automatic: true })), { ...task('manual', 0), paused: true }];
  for (const opts of [{ stable: false }, { stable: true, hold: true }, { stable: true, incomplete: true }]) assert.equal(decide(row(30), paused, opts).resume, undefined);
  assert.equal(decide(row(20), paused, { stable: true }).resume, undefined);
  for (const free of [21, 23, 23.3]) assert.equal(decide(row(free), paused, { stable: true }).resume, undefined);
  assert.equal(decide(row(23.31), paused, { stable: true }).resume, 'slow');
  assert.equal(decide({ ...row(2.5), kind: 'memory' }, paused, { stable: true }).resume, undefined);
  assert.equal(decide(row(21, 1.5), paused, { stable: true }).resume, undefined);
  const plan = decide({ ...row(1.2, 0.1), kind: 'memory' });
  assert.equal(plan.ready, false);
  assert.match(plan.alerts.join(), /retain RAM/);
});
test('monotonic windows distinguish cleanup, rising use and resets', () => {
  const samples = [
    { time: 0, bytes: 200 },
    { time: 30000, bytes: 250 },
    { time: 60000, bytes: 300 },
  ];
  assert.equal(trend(samples).rate, 100);
  assert.equal(trend(samples, 'bytes', -1).rate, 0);
  assert.equal(trend([...samples, { time: 61000, bytes: 0 }]).rate, 0);
  assert.equal(trend([...samples, { time: 1000, bytes: 999 }]).rate, 0);
});
test('never signal a replacement or after cancellation, require immutable postcondition', async () => {
  const target = { containerId: 'a'.repeat(64), name: 'session', execution: 'execution' };
  const history = [];
  let state = 'running',
    started = '2026-12-31T10:00:00Z';
  const options = {
    current: () => true,
    persist: async outcome => history.push(outcome),
    read: async ([action]) => {
      if (action === 'inspect') return JSON.stringify([target.containerId, '/session', 'execution', started, state]);
      history.push(action);
      state = 'paused';
      return target.containerId;
    },
  };
  await change(target, true, options);
  assert.deepEqual(history, ['pending', 'pause', 'confirmed']);
  started = '2026-12-31T11:00:00Z';
  await assert.rejects(change(target, false, options), /identity changed/);
  await assert.rejects(change({ ...target, started: null }, false, { ...options, current: () => false }), /state changed/);
  assert.equal(history.length, 3);
});
test('controller samples managed work, warns on pressure and durably respects administrator holds', async () => {
  const records = { operator: { hold: true } };
  let time = 0;
  const sessionInfo = { executionUuid: 'example', isolationBackend: 'docker', observedContainerId: 'b'.repeat(64) };
  const calls = [];
  const tick = controller({
    signal: new AbortController().signal,
    clock: () => time,
    now: () => time,
    sessions: () => [{ sessionName: 'eligible', sessionInfo }],
    stats: async () => new Map(),
    collect: async () => ({ host: 'test', rows: [{ ...row(4), at: time }], gaps: [] }),
    read: async name => records[name],
    save: async (name, value) => {
      records[name] = value;
    },
    pause: async id => {
      calls.push(id);
      return { success: true };
    },
  });
  await tick();
  assert.deepEqual(calls, ['eligible']);
  assert.equal(records.current.ready, false);
  assert.equal(records.current.hold, true);
});
test('hold, expired samples and allocated bytes apply to the same admission lease', async t => {
  const previous = process.env.HIVE_MIND_STATE_DIR;
  const dir = await mkdtemp(join(tmpdir(), 'capacity-'));
  process.env.HIVE_MIND_STATE_DIR = dir;
  t.after(async () => {
    if (previous) process.env.HIVE_MIND_STATE_DIR = previous;
    else delete process.env.HIVE_MIND_STATE_DIR;
    await rm(dir, { recursive: true, force: true });
  });
  const state = { reports: [{ ...row(23), peak: 0, at: Date.now() }], config: policy(), at: Date.now(), ready: true, stable: true };
  await saveState('current', state);
  assert.equal(await barrier(), null);
  assert.match(await barrier({ extra: 15 * GB }), /Insufficient/);
  assert.match(await barrier({ recovery: true }), /Insufficient/);
  assert.equal(await barrier({ recovery: true, supervised: true }), null);
  await saveState('current', { ...state, reports: [{ ...state.reports[0], kind: 'memory', free: 2.5 * GB }] });
  assert.match(await barrier({ recovery: true }), /RAM/);
  await saveState('current', state);
  await withCapacity({}, () => withCapacity({}, async () => {}));
  await saveState('operator', { hold: true });
  await assert.rejects(
    withCapacity({}, async () => {}),
    /hold/
  );
  await saveState('operator', { hold: false });
  await saveState('current', { ...state, at: 1 });
  assert.match(await barrier(), /fresh/);
});

test('nine interruptions and two terminal attempts require stable relief and fresh worker activity between starts', async () => {
  const { recoveryOrder } = await import('../src/pressure/recovery.mjs');
  const sessions = Array.from({ length: 11 }, (_, i) => ({
    sessionInfo: {
      executionUuid: 'task-' + i,
      isolationBackend: 'docker',
      observedContainerId: 'id-' + i,
      containerFilesystemLastBytes: ((11 - i) * GB) / 3,
      ...(i < 9 ? { recoveryWait: { notBefore: now - 50, attempt: 1 } } : { completionExitCode: i - 9, completionNotifiedAt: now }),
      stopRequestedByUser: i === 8,
      stopPending: i === 7,
    },
  }));
  const order = (free, rate = 0) => recoveryOrder(sessions, decide(row(free, rate), [], { recovering: true, stable: true }), policy(), now);
  assert.equal(order(20).next, undefined);
  assert.equal(order(23).next, undefined);
  assert.equal(order(24, 0.2).next, undefined);
  assert.equal(order(25).next, 'task-6');
  assert.equal(order(25).candidates.length, 7);
  const started = sessions[6].sessionInfo;
  delete started.recoveryWait;
  started.killRecoveryStartedAt = new Date(now - 10).toISOString();
  assert.equal(order(25).waiting, 'task-6');
  assert.equal(order(25).next, undefined);
  started.worker = { activity: new Date(now - 1000).toISOString() };
  assert.equal(order(25).next, undefined);
  started.worker.activity = new Date(now).toISOString();
  assert.equal(order(25, 2).next, undefined);
  assert.equal(order(25).next, 'task-5');
});

test('a capacity hold with verified cleanup does not exhaust or reset the retry budget', async () => {
  const { recordPreparation, restoredRetryReason } = await import('../src/lib/queue/launch-retry.mjs');
  const item = { launchHistory: ['mounts (EBUSY)'], nextAttemptAt: Date.now() + 30000 };
  const failure = { stage: 'mounts', code: 'EAGAIN', cleanup: 'verified', retryable: true };
  for (let i = 0; i < 9; i++) {
    const result = recordPreparation(item, failure, true);
    assert.equal(result.retry, true);
    item.waitingReason = result.reason;
    assert.match(restoredRetryReason(JSON.parse(JSON.stringify(item))), /headroom/);
  }
  assert.deepEqual(item.launchHistory, ['mounts (EBUSY)']);
  assert.equal(recordPreparation(item, { ...failure, cleanup: 'unconfirmed' }, true).retry, false);
  assert.equal(recordPreparation({}, failure).history.length, 1);
});

test('private log and WAL blocks are scoped by device, ignoring aliases and unrelated host paths', async t => {
  const { mkdir, lstat, writeFile } = await import('node:fs/promises');
  const { taskFiles, diskActivity } = await import('../src/pressure/files.mjs');
  const home = await mkdtemp(join(tmpdir(), 'usage-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const logPath = join(home, 'task.log');
  const dir = join(home, '.codex', '.hive-mind-sqlite-forks', 'example', 'work');
  await mkdir(dir, { recursive: true });
  const wal = join(dir, 'history.sqlite-wal');
  await writeFile(logPath, 'a');
  await writeFile(wal, 'b');
  const a = { sessionName: 'example-resume-1', sessionInfo: { observedContainerId: 'a', logPath, tool: 'codex' } };
  const b = { sessionName: 'other', sessionInfo: { observedContainerId: 'b', logPath } };
  const files = (await taskFiles([a, b], home)).get('a');
  const stat = await lstat(wal);
  assert.deepEqual(files, [{ dev: String(stat.dev), role: 'database', bytes: stat.blocks * 512 }]);
  const activity = [{ ...files[0], rate: 7 }];
  assert.equal(diskActivity({ id: 'vm-' + stat.dev, roles: ['root'] }, { rate: 5 }, activity).rate, 12);
  assert.equal(diskActivity({ id: 'host-2', roles: ['database'] }, { rate: 5 }, activity).rate, 7);
  assert.equal(diskActivity({ id: 'host-3', roles: ['logs'] }, { rate: 5 }, activity).rate, undefined);
});

test('quick bot handover retains a sustained host forecast without trusting another host or a clock reset', async () => {
  let at = 60000,
    free = 30,
    host = 'original';
  const records = {};
  const start = () => {
    const boot = at;
    return controller({
      clock: () => at - boot,
      now: () => at,
      sessions: () => [],
      stats: async () => new Map(),
      collect: async () => ({ host, rows: [{ ...row(free), at }], gaps: [] }),
      read: async name => records[name],
      save: async (name, value) => {
        records[name] = JSON.parse(JSON.stringify(value));
      },
    });
  };
  const tick = start();
  for (let i = 0; i < 5; i++) {
    free -= 0.25;
    await tick();
    at += 5000;
  }
  assert.equal(records.current.ready, false);
  const snapshot = records.current;
  const restored = await start()();
  assert.equal(restored.ready, false);
  assert.equal(restored.reports[0].confidence, 'sustained');
  assert.ok(restored.reports[0].rate > 2 * GB);
  for (const [name, instant] of [
    ['other', at],
    ['original', 100],
    ['original', at + 16000],
  ]) {
    records.current = snapshot;
    host = name;
    at = instant;
    assert.equal((await start()()).reports[0].rate, 0);
  }
});

test('ordinary arrivals and SQLite copies preserve the recovery reserve while a batch is staged', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'staged-admission-'));
  const previous = process.env.HIVE_MIND_STATE_DIR;
  process.env.HIVE_MIND_STATE_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.HIVE_MIND_STATE_DIR;
    else process.env.HIVE_MIND_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  async function plan(free, recovering = true, tasks = [], stable = true) {
    const at = Date.now();
    const config = policy();
    const disk = { ...row(free), at };
    await saveState('current', { at, config, stable, ...forecast([disk], tasks, { now: at, config, stable, recovering }) });
  }
  await plan(21.1);
  assert.ok(await barrier());
  await plan(21.1, false, [{ ...task('stopped-by-policy', 0.03), automatic: true, paused: true }]);
  assert.ok(await barrier());
  await plan(25, true, [], false);
  assert.ok(await barrier());
  await plan(25);
  assert.equal(await barrier(), null);
  assert.match(await barrier({ extra: 5 * GB }), /Insufficient/);
  await plan(21.1, false);
  assert.equal(await barrier(), null);
});

test('handover retains the growing writer across a cached layer sample, without transferring it to a replacement', async () => {
  const records = {};
  let at = 60000,
    free = 40.4;
  const sessionInfo = { executionUuid: 'original', isolationBackend: 'docker', observedContainerId: 'a'.repeat(64), containerFilesystemLastObservedAt: new Date(at).toISOString(), containerFilesystemLastBytes: GB };
  const start = () => {
    const boot = at;
    return controller({
      signal: new AbortController().signal,
      clock: () => at - boot,
      now: () => at,
      sessions: () => [{ sessionName: 'writer', sessionInfo }],
      stats: async () => new Map(),
      collect: async () => ({ host: 'original', rows: [{ ...row(free), at }], gaps: [] }),
      read: async name => records[name],
      save: async (name, value) => {
        records[name] = JSON.parse(JSON.stringify(value));
      },
      pause: async () => ({ success: true }),
    });
  };
  const tick = start();
  await tick();
  at += 5000;
  free -= 0.25;
  sessionInfo.containerFilesystemLastBytes += GB / 4;
  sessionInfo.containerFilesystemLastObservedAt = new Date(at).toISOString();
  await tick();
  assert.equal(records.current.demand[0].growth.host, 3 * GB);
  const snapshot = records.current;
  at += 5000;
  free -= 0.25;
  const restored = await start()();
  assert.deepEqual(restored.pause, ['writer']);
  assert.equal(restored.demand[0].growth.host, 3 * GB);
  for (const field of ['observedContainerId', 'executionUuid']) {
    records.current = snapshot;
    const previous = sessionInfo[field];
    sessionInfo[field] = 'b'.repeat(64);
    assert.deepEqual((await start()()).pause, []);
    sessionInfo[field] = previous;
  }
});

test('a missing RAM counter stays unknown and cannot extend the life of a recovery estimate', async () => {
  let at = now,
    bytes = GB;
  const records = {};
  const id = 'c'.repeat(64);
  const tick = controller({
    clock: () => at,
    now: () => at,
    sessions: () => [{ sessionName: 'ram', sessionInfo: { executionUuid: 'active', isolationBackend: 'docker', observedContainerId: id } }],
    stats: async () => new Map([[id, bytes]]),
    collect: async () => ({ host: 'original', rows: [{ ...row(32), kind: 'memory', at }], gaps: [] }),
    read: async name => records[name],
    save: async (name, value) => {
      records[name] = JSON.parse(JSON.stringify(value));
    },
  });
  await tick();
  at += 5000;
  bytes += GB / 4;
  assert.equal((await tick()).demand[0].growth.host, 3 * GB);
  bytes = undefined;
  at += 5000;
  const missing = (await tick()).demand[0];
  assert.equal(missing.growth.host, 3 * GB);
  assert.equal(missing.measured.host, now + 5000);
  assert.equal(missing.counters.ram, undefined);
  at += 595000;
  assert.equal((await tick()).demand[0].growth.host, undefined);
});

test('charge the layer to a dedicated image pool once per measurement source', async () => {
  const { diskActivity } = await import('../src/pressure/files.mjs');
  const disks = [
    { id: 'host-1', roles: ['system', 'logs'] },
    { id: 'host-2', roles: ['image'] },
    { id: 'vm-3', roles: ['root'] },
    { id: 'host-4', roles: ['database'] },
  ];
  const rates = disks.map(disk => diskActivity(disk, { rate: 5 }, [{ role: 'logs', dev: '3', rate: 2 }], disks).rate);
  assert.deepEqual(rates, [2, 5, 7, undefined]);
});

test('a separate full log or audit mount only pauses its managed writers', async () => {
  const { localFilesystems } = await import('../src/pressure/files.mjs');
  const entries = ['codex', 'claude', 'agent'].map((tool, index) => ({ sessionName: tool, sessionInfo: { tool, logPath: '/private/log-' + index + '/output', executionUuid: tool, isolationBackend: 'docker', observedContainerId: String(index).repeat(64) } }));
  const seen = new Set();
  const inspect = async path => {
    assert.ok(!seen.has(path));
    seen.add(path);
    const dev = path === '/private/log-1' ? 2 : path.endsWith('/.hive-mind-audit/codex') ? 3 : path.endsWith('/work') ? 4 : path.startsWith('/xdg/') ? 5 : path.startsWith('/claude/') ? 6 : 1;
    return [{ dev }, { blocks: 100, bfree: 50, bavail: dev === 2 || dev === 3 ? 4 : 50, bsize: GB, files: 10000, ffree: 4000 }];
  };
  const collected = await localFilesystems(entries, { root: '/', home: '/home', temporary: '/tmp', state: '/home' }, { XDG_DATA_HOME: '/xdg', CLAUDE_CONFIG_DIR: '/claude' }, inspect);
  assert.equal(collected.volumes.length, 6);
  assert.deepEqual(collected.gaps, []);
  assert.ok(!JSON.stringify(collected.volumes).includes('/private/'));
  const calls = [];
  const tick = controller({
    signal: new AbortController().signal,
    clock: () => now,
    now: () => now,
    sessions: () => entries,
    stats: async () => new Map(),
    collect: async tracked => {
      assert.deepEqual(tracked, entries);
      return { host: 'native', gaps: [], rows: collected.volumes.map(volume => ({ ...volume, ...row(volume.availableBytes / GB, 0, 'native-' + volume.id) })) };
    },
    read: async () => null,
    save: async () => {},
    pause: async id => {
      calls.push(id);
      return { success: true };
    },
  });
  await tick();
  assert.deepEqual(calls.sort(), ['claude', 'codex']);
});

test('bound audit attribution to private runs and reject links and incomplete directory totals', async t => {
  const { taskFiles } = await import('../src/pressure/files.mjs');
  const { mkdir, writeFile, symlink, link, lstat } = await import('node:fs/promises');
  const home = await mkdtemp(join(tmpdir(), 'audit-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, '.codex', '.hive-mind-audit', 'example', 'run-one');
  await mkdir(join(root, 'log'), { recursive: true });
  const log = join(root, 'log', 'session.log');
  await writeFile(log, 'test');
  const other = join(home, 'unrelated');
  await writeFile(other, 'other');
  await symlink(other, join(root, 'session_index.jsonl'));
  await link(other, join(root, 'history.jsonl'));
  const entry = { sessionName: 'example-resume-1', sessionInfo: { tool: 'codex', observedContainerId: 'a' } };
  const stat = await lstat(log);
  assert.deepEqual((await taskFiles([entry], home)).get('a'), [{ role: 'audit', dev: String(stat.dev), bytes: stat.blocks * 512 }]);
  for (let i = 0; i < 66; i++) await writeFile(join(root, 'log', String(i)), 'a');
  assert.equal((await taskFiles([entry], home)).get('a'), undefined);
});

test('a managed root never admits from the previous generation or a missing checkpoint', async t => {
  const previous = process.env.HIVE_MIND_STATE_DIR;
  const dir = await mkdtemp(join(tmpdir(), 'managed-'));
  process.env.HIVE_MIND_STATE_DIR = dir;
  t.after(async () => {
    if (previous) process.env.HIVE_MIND_STATE_DIR = previous;
    else delete process.env.HIVE_MIND_STATE_DIR;
    await rm(dir, { recursive: true, force: true });
  });
  const at = Date.now();
  await saveState('managed', { at });
  assert.match(await barrier({ recovery: true }), /fresh/);
  const state = { reports: [{ ...row(30), peak: 0, at }], config: policy(), at: at - 1, ready: true, stable: true };
  await saveState('current', state);
  assert.match(await barrier(), /fresh/);
  await saveState('current', { ...state, at });
  assert.equal(await barrier(), null);
  await rm(join(dir, 'pressure', 'current.json'));
  await assert.rejects(
    withCapacity({ recovery: true, supervised: true }, () => assert.fail('dispatched')),
    /fresh/
  );
});

test('pressure checkpoints release only their own anonymous reserve on full disk or quota', async t => {
  const { checkpointStore } = await import('../src/pressure/checkpoint.mjs');
  const { readdir, readFile, writeFile } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'checkpoints-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'unrelated'), 'safe');
  for (const code of ['ENOSPC', 'EDQUOT']) {
    let writes = 0;
    const store = checkpointStore(dir, async name => {
      writes++;
      if (name === 'actions' && (writes === 2 || writes > 3)) throw Object.assign(new Error('full'), { code });
    });
    try {
      await store.save('current', { ready: true });
      assert.equal(store.reserved(), true);
      assert.deepEqual(await readdir(dir), ['unrelated']);
      await store.save('actions', []);
      assert.equal(writes, 3);
      assert.equal(store.reserved(), false);
      await assert.rejects(store.save('actions', []), { code });
      assert.equal(writes, 4);
      await store.save('current', { ready: false });
      assert.equal(store.reserved(), false);
      assert.equal(await readFile(join(dir, 'unrelated'), 'utf8'), 'safe');
    } finally {
      await store.close();
    }
  }
});

test('an earlier unpause never verifies a later manager recovery of the same container', async () => {
  const { recoveryOrder } = await import('../src/pressure/recovery.mjs');
  const { sessionPhases } = await import('../src/lib/sessions/monitor/terminal-progress.mjs');
  const journal = [{ action: 'unpause', outcome: 'confirmed', at: now - 3000, execution: 'first', containerId: 'a' }];
  const active = { executionUuid: 'first', isolationBackend: 'docker', observedContainerId: 'a', recoveryLifecycle: { kind: 'container', manager: true, startedAt: new Date(now - 1000).toISOString() }, worker: { activity: new Date(now - 2000).toISOString() } };
  const next = { executionUuid: 'next', isolationBackend: 'docker', observedContainerId: 'b', recoveryWait: { notBefore: now, attempt: 1 } };
  const order = () =>
    recoveryOrder(
      [active, next].map(sessionInfo => ({ sessionInfo })),
      decide(row(30), [], { recovering: true, stable: true }),
      policy(),
      now,
      [],
      journal
    );
  assert.equal(order().waiting, 'first');
  assert.equal(order().next, undefined);
  active.worker.activity = new Date(now + 1000).toISOString();
  assert.equal(order().next, undefined);
  assert.equal(sessionPhases([active], now).verifiedResumed, 0);
  active.worker.activity = new Date(now).toISOString();
  assert.equal(order().next, 'next');
  assert.equal(sessionPhases([active], now).verifiedResumed, 1);
  next.stopPending = {};
  assert.equal(sessionPhases([next], now).held, 1);
  assert.equal(order().next, undefined);
});

test('a dedicated host pool at 4 GB pauses writable Docker mounts only', async () => {
  const sessions = ['bind', 'reader', 'sibling', 'volume', 'parent'].map((sessionName, index) => ({ sessionName, sessionInfo: { executionUuid: 'job-' + sessionName, isolationBackend: 'docker', observedContainerId: String(index).repeat(64) } }));
  const mounts = [
    { Type: 'bind', Source: '/srv/cache/sub', RW: true },
    { Type: 'bind', Source: '/srv/cache', RW: false },
    { Type: 'bind', Source: '/srv/cache-other', RW: true },
    { Type: 'volume', Name: 'cache-data', Source: '/var/lib/docker/volumes/cache-data/_data', RW: true },
    { Type: 'bind', Source: '/srv', RW: true },
  ];
  const records = sessions.map(({ sessionName, sessionInfo }, i) => [sessionInfo.observedContainerId, '/' + sessionName, sessionInfo.executionUuid, [mounts[i]]]);
  const read = async () =>
    records
      .map(r => JSON.stringify(r))
      .reverse()
      .join('\n');
  const mapping = { 'mount.cache': ['/srv/cache'], 'mount.data': ['volume:cache-data'] };
  const pool = { ...row(4), roles: Object.keys(mapping) };
  const calls = [];
  const tick = controller({
    signal: new AbortController().signal,
    clock: () => now,
    now: () => now,
    sessions: () => sessions,
    stats: async () => new Map(),
    collect: async tracked => {
      assert.ok(await scopeMounts([pool], tracked, mapping, read));
      return { host: 'node-a', gaps: [], rows: [pool] };
    },
    read: async () => null,
    save: async (_key, value) => assert.ok(!JSON.stringify(value).includes('/srv/')),
    pause: async id => {
      calls.push(id);
      return { success: true };
    },
  });
  await tick();
  assert.deepEqual(calls.sort(), ['bind', 'parent', 'volume']);
});

test('never exclude unknown writers on partial inspect, wrong identity, invalid mapping or shared system pool', async () => {
  const id = 'a'.repeat(64);
  const sessions = [{ sessionName: 'worker', sessionInfo: { observedContainerId: id, executionUuid: 'job' } }];
  const pool = { roles: ['mount.cache'], writers: new Set() };
  const mapping = { 'mount.cache': ['/data'] };
  const valid = JSON.stringify([id, '/worker', 'job', []]);
  for (const output of ['', valid + '\n' + valid, valid.replace('job', 'other'), valid.replace('worker', 'another'), valid.replace(id, 'b'.repeat(64)), JSON.stringify([id, '/worker', 'job', [{ Type: 'bind', Source: '/data' }]])]) {
    assert.equal(await scopeMounts([pool], sessions, mapping, async () => output), false);
    assert.equal(pool.writers, undefined);
  }
  for (const bad of [null, {}, { 'mount.cache': ['/'] }, { 'mount.cache': ['/a/../b'] }, { 'mount.cache': [] }, { 'mount.other': ['/data'] }]) {
    assert.equal(await scopeMounts([pool], sessions, bad, async () => valid), false);
  }
  assert.ok(await scopeMounts([pool], sessions, mapping, async () => valid));
  assert.equal(pool.writers.size, 0);
  pool.roles.push('system');
  assert.ok(await scopeMounts([pool], sessions, mapping));
  assert.equal(pool.writers, undefined);
  assert.equal(await scopeMounts([pool], sessions, { ...mapping, system: ['/x'] }), false);
});

test('an unconfirmed action in cooldown cannot contribute forecast relief', () => {
  assert.deepEqual(decide(row(16, 1.6), [{ ...task('held', 1), held: true }, task('next', 0.6)]).pause, ['next']);
});

test('one shared writer can protect two pools and emergency pauses always come first', () => {
  const shared = { id: 'shared', scopes: ['host', 'other'], growth: { host: 0.55 * GB, other: 0.55 * GB } };
  const writers = [task('first', 0.6), task('second', 0.6, 'other'), shared];
  for (const disks of [
    [row(17, 1.15), row(17, 1.15, 'other')],
    [row(17, 1.15), row(4, 1.15, 'other')],
  ]) {
    const plan = forecast(disks, writers, { now });
    assert.deepEqual(plan.pause, disks[1].free === 4 * GB ? ['second', 'shared'] : ['shared']);
    assert.deepEqual(plan.reports[0].selected, ['shared']);
    assert.equal(plan.reports[0].remaining, 0.6 * GB);
  }
});

test('overlapping pressure across task groups keeps a bounded fallback', () => {
  const work = Array.from({ length: 18 }, (_, i) => task(String(i), 0.1, i % 2 ? 'left' : 'right'));
  work[0].scopes.push('left');
  work[0].growth.left = 1;
  const plan = forecast([row(14.5, 0.9, 'left'), row(14.5, 0.9, 'right')], work, { now });
  assert.equal(plan.pause.length, 10);
  assert.ok(plan.alerts.some(note => note.includes('search limit')));
  assert.deepEqual(
    plan.reports.map(r => r.remaining),
    [0.4 * GB - 1, 0.4 * GB]
  );
});
