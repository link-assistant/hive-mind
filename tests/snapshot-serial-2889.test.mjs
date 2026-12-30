/**
 * In-place kill recoveries snapshot one container at a time, and only with
 * enough free disk (#2889).
 * @hive-mind-test-suite default
 */
import test from 'node:test';
import { parseDockerContainerWritableLayerSizeOutput } from '../src/lib/docker/isolation/inventory.mjs';
import assert from 'node:assert/strict';
import { resumeKilledSessionInPlace, IN_PLACE_SKIP_REASONS } from '../src/lib/sessions/kill/resume.in-place.mjs';
import { recoverKilledSession } from '../src/lib/sessions/kill/resume.mjs';
import { RESUME_MODES } from '../src/lib/docker/isolation/resume.mjs';
import { createSnapshotQueue, evaluateSnapshotDiskHeadroom, formatSnapshotDiskWait, SNAPSHOT_DISK_RESERVE_BYTES } from '../src/lib/sessions/kill-recovery-snapshot-guard.mjs';

const GIB = 1024 ** 3;
const URL = 'https://github.com/link-assistant/router/issues/724';
const info = (name, layerGiB) => ({ command: 'solve', commandAlias: 'codex', args: [URL, '--tool', 'codex'], tool: 'codex', isolationBackend: 'docker', sessionId: name, executionUuid: `${name}-uuid`, containerFilesystemLastBytes: Number.isFinite(layerGiB) ? layerGiB * GIB : undefined });
const plan = { attempt: 1, command: { binary: 'solve', args: [URL, '--tool', 'codex', '--resume', 'thread'] } };

function fakeRunner({ freeGiB = null } = {}) {
  const state = { active: 0, maxActive: 0, resumed: [] };
  let free = freeGiB;
  const runner = {
    state,
    setFree: value => {
      free = value;
    },
    checkDockerContainerExists: async () => true,
    checkDockerDiskSpace: async () => (Number.isFinite(free) ? { availableGiB: free, dataRoot: '/var/lib/docker' } : null),
    resumeIsolatedSession: async identifier => {
      state.active++;
      state.maxActive = Math.max(state.maxActive, state.active);
      await new Promise(resolve => setTimeout(resolve, 20));
      state.active--;
      state.resumed.push(identifier);
      const name = identifier.replace(/-uuid$/, '');
      return { success: true, uuid: identifier, mode: RESUME_MODES.DOCKER_SNAPSHOT, sessionName: `${name}-resume-1`, previousSessionName: name, snapshotImage: `start-command-resume/${name}:1` };
    },
    checkResumedDockerStartup: async () => ({ failed: false }),
  };
  return runner;
}

test('router incident: four concurrent recoveries commit one snapshot at a time', async () => {
  const runner = fakeRunner({ freeGiB: 500 });
  const queue = createSnapshotQueue();
  const notices = [];
  const names = ['router-724', 'router-725', 'router-727', 'router-728'];
  const results = await Promise.all(names.map((name, i) => resumeKilledSessionInPlace({ sessionName: name, sessionInfo: info(name, [11, 21.2, 23.5, 36.8][i]), plan, runner, notify: async event => notices.push(event), snapshotGuard: { queue } })));
  assert.equal(runner.state.maxActive, 1);
  assert.deepEqual(
    results.map(r => r.resumed),
    [true, true, true, true]
  );
  assert.ok(notices.some(event => /Waiting for \d+ other container snapshot/.test(event.reason || '')));
});

test('a snapshot that does not fit the free disk is not started; recovery falls back', async () => {
  const runner = fakeRunner({ freeGiB: 52 });
  const notices = [];
  let clock = 0;
  const result = await resumeKilledSessionInPlace({ sessionName: 'router-728', sessionInfo: info('router-728', 36.8), plan, runner, notify: async event => notices.push(event), snapshotGuard: { queue: createSnapshotQueue(), sleep: async ms => (clock += ms), now: () => clock } });
  assert.equal(result.resumed, false);
  assert.equal(result.reason, IN_PLACE_SKIP_REASONS.INSUFFICIENT_DISK);
  assert.match(result.error, /Waiting for disk: 52\.0 GiB free.*83\.6 GiB needed.*36\.8 GiB container/);
  assert.equal(runner.state.resumed.length, 0);
  assert.equal(notices.filter(event => /^Waiting for disk/.test(event.reason || '')).length, 1);
});

test('a snapshot waits for disk and proceeds once space appears', async () => {
  const runner = fakeRunner({ freeGiB: 20 });
  let clock = 0;
  const result = await resumeKilledSessionInPlace({
    sessionName: 'router-724',
    sessionInfo: info('router-724', 11),
    plan,
    runner,
    snapshotGuard: {
      queue: createSnapshotQueue(),
      now: () => clock,
      sleep: async ms => {
        clock += ms;
        runner.setFree(40);
      },
    },
  });
  assert.equal(result.resumed, true);
  assert.equal(runner.state.resumed.length, 1);
});

test('unmeasured free space blocks the snapshot; an unmeasured layer must still leave the reserve', async () => {
  const runner = fakeRunner();
  const result = await resumeKilledSessionInPlace({ sessionName: 'x', sessionInfo: info('x'), plan, runner, snapshotGuard: { queue: createSnapshotQueue(), waitMs: 0 } });
  assert.equal(result.resumed, false);
  assert.equal(result.unverifiedDisk, true);
  assert.equal(evaluateSnapshotDiskHeadroom({ writableBytes: 5 * GIB, availableBytes: null }).ok, true);
  // Issue #2889: 1 byte free used to pass because the layer size was unknown.
  const nearlyFull = evaluateSnapshotDiskHeadroom({ writableBytes: null, availableBytes: 1 });
  assert.deepEqual([nearlyFull.ok, nearlyFull.requiredBytes], [false, SNAPSHOT_DISK_RESERVE_BYTES]);
  assert.match(formatSnapshotDiskWait(nearlyFull), /10\.0 GiB needed to snapshot this unmeasured container safely/);
  assert.equal(evaluateSnapshotDiskHeadroom({ writableBytes: null, availableBytes: 20 * GIB }).ok, true);
});

test('through recoverKilledSession, a disk refusal reports why and starts fresh', async () => {
  const runner = { ...fakeRunner({ freeGiB: 12 }), generateSessionId: () => 'fresh', executeWithIsolation: async () => ({ success: true, executionUuid: 'fresh-uuid' }) };
  const events = [];
  const tracked = [];
  const recovered = await recoverKilledSession({
    sessionName: 'router-725',
    sessionInfo: info('router-725', 21.2),
    runner,
    killed: true,
    env: { HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' },
    snapshotGuard: { queue: createSnapshotQueue(), waitMs: 0 },
    readLastSessionId: () => 'thread',
    trackSession: (name, data) => tracked.push({ name, data }),
    onLifecycle: async event => events.push(event),
  });
  assert.equal(recovered.resumed, true);
  assert.equal(recovered.inPlace, false);
  const note = events.find(event => event.stage === 'accepted')?.reason;
  assert.match(note, /In-place resume unavailable.*Fresh container fresh uses published work.*Unpushed edits and caches/);
  assert.equal(tracked[0].data.recoveryContext.note, note);
  assert.equal(tracked[0].name, 'fresh');
  assert.ok(events.some(event => /Not snapshotting router-725: Waiting for disk/.test(event.reason || '')));
});

test('accepted Docker recovery reports the mode returned by the launcher', async () => {
  for (const mode of [RESUME_MODES.DOCKER_START, RESUME_MODES.DOCKER_SNAPSHOT]) {
    const runner = fakeRunner({ freeGiB: 500 });
    runner.inspectDockerTaskLaunch = async () => ({ commandHandoff: true });
    runner.resumeIsolatedSession = async () => ({ success: true, mode, sessionName: mode === RESUME_MODES.DOCKER_START ? 'router-725' : 'router-725-resume-1' });
    runner.executeWithIsolation = async () => assert.fail('the retained workspace should be reused');
    runner.generateSessionId = () => assert.fail('the launcher already supplied a session');
    const events = [];
    const recovered = await recoverKilledSession({
      sessionName: 'router-725',
      sessionInfo: info('router-725', 21.2),
      runner,
      killed: true,
      env: { HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' },
      readLastSessionId: () => 'thread',
      trackSession: () => {},
      onLifecycle: async event => events.push(event),
    });
    assert.equal(recovered.inPlace, true);
    assert.ok(events.find(event => event.stage === 'accepted')?.reason.includes(`Resume accepted (${mode})`));
    assert.ok(events.every(event => !event.reason?.includes('no snapshot needed')));
  }
});

test('a synchronous queue notice failure cannot open the FIFO behind an active snapshot', async () => {
  const queue = createSnapshotQueue();
  const order = [];
  const gate = Promise.withResolvers();
  const first = queue.run(async () => {
    await gate.promise;
    order.push(1);
  });
  const second = queue.run(() => order.push(2), {
    onQueued() {
      throw new Error('delivery failed');
    },
  });
  const third = queue.run(() => order.push(3));
  const done = Promise.allSettled([first, second, third]);
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  await done;
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(queue.pending(), 0);
});

test('stop during queueing or launch notice prevents cache mutation or resume', async () => {
  for (const timing of ['queued', 'snapshot', 'handoff']) {
    const sessionInfo = info('x', 1);
    const queue = createSnapshotQueue();
    const runner = fakeRunner({ freeGiB: 100 });
    runner.inspectDockerTaskLaunch = () => ({ commandHandoff: timing === 'handoff', startGate: 'fail-closed' });
    let prunes = 0;
    runner.pruneStoppedContainerCaches = () => {
      prunes++;
      return { pruned: false, freedBytes: 0 };
    };
    const gate = Promise.withResolvers();
    const first = queue.run(() => gate.promise);
    const notify = ({ reason }) => {
      if (/^Waiting for 1 other/.test(reason)) {
        if (timing === 'queued') sessionInfo.stopPending = {};
        gate.resolve();
      } else sessionInfo.stopPending = {};
    };
    if (timing === 'handoff') gate.resolve();
    const result = await resumeKilledSessionInPlace({ sessionName: 'x', sessionInfo, plan, runner, notify, snapshotGuard: { queue } });
    await first;
    assert.equal(prunes, timing === 'snapshot' ? 1 : 0);
    assert.equal(result.reason, 'stopped-by-user');
    assert.equal(runner.state.resumed.length, 0);
  }
});

test('measure the stopped layer after pruning and refuse stale or failed disk samples', async () => {
  for (const failure of ['disk', 'layer', 'stale']) {
    const runner = fakeRunner({ freeGiB: 100 });
    runner.getDockerContainerWritableLayerSize = () => {
      if (failure === 'layer') throw new Error('inspect refused');
      return 80 * GIB;
    };
    if (failure === 'disk')
      runner.checkDockerDiskSpace = () => {
        throw new Error('data root unavailable');
      };
    const result = await resumeKilledSessionInPlace({ sessionName: 'x', sessionInfo: info('x', 1), plan, runner, snapshotGuard: { queue: createSnapshotQueue(), waitMs: 0 } });
    assert.equal(result.unverifiedDisk, failure !== 'stale');
    assert.equal(result.resumed, false);
    assert.equal(runner.state.resumed.length, 0);
  }
});

test('a partial Docker layer size is unknown', () => {
  for (const value of ['123oops', '1\n2', '99999999999999999', '-1', '0.5']) assert.equal(parseDockerContainerWritableLayerSizeOutput(value), null);
  assert.equal(parseDockerContainerWritableLayerSizeOutput('0\n'), 0);
});

test('an uncertain resume receipt cannot trigger a second launch', async () => {
  let launches = 0;
  const runner = {
    ...fakeRunner({ freeGiB: 100 }),
    resumeIsolatedSession: async () => ({ success: false, uncertain: true, error: 'incomplete receipt' }),
    generateSessionId: () => 'fresh',
    executeWithIsolation: async () => {
      launches++;
      return { success: true };
    },
  };
  const result = await recoverKilledSession({ sessionName: 'x', sessionInfo: info('x', 1), runner, killed: true, env: { HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' }, readLastSessionId: () => 'thread', trackSession: () => {} });
  assert.equal(launches, 0);
  assert.equal(result.reason, 'resume-unconfirmed');
});
