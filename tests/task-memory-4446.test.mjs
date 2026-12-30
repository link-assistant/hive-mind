// @hive-mind-test-suite default
import test from 'node:test';
import assert from 'node:assert/strict';
import { managedMemory, afterOom, effectiveMemory, ancestorLimits, verifiedLimit, runtimeMemory } from '../src/lib/docker/task-memory.mjs';
import { applyDockerContainerResourceLimits, resolveContainerResourceLimits } from '../src/lib/docker/container-resource-limits.mjs';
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
  const nested = await ancestorLimits(1, id, file => (file === '/proc/1/cgroup' ? '0::/parent/docker-' + id + '.scope/init.scope' : file === '/sys/fs/cgroup/parent/memory.max' ? '400' : '100'));
  assert.deepEqual(nested, [400]);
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

import { recoveryAdmission } from '../src/lib/docker/task-memory.mjs';
test('host pressure defers recovery without shrinking a ceiling and a failed floor stops the chain', () => {
  let requested = afterOom(managedMemory({}, {}), { event: '1', kills: 1, container: 'task' });
  const limits = { requested, capacityBytes: 1000 };
  assert.equal(recoveryAdmission(limits, { availableBytes: 300 }).ok, false);
  assert.equal(recoveryAdmission(limits, {}).ok, false);
  assert.equal(recoveryAdmission(limits, { availableBytes: 700 }).ok, true);
  assert.equal(limits.requested.memoryPolicy.attempt, 1);
  for (let kills = 2; kills <= 7; kills++) requested = afterOom(requested, { event: String(kills), kills, container: 'task' });
  assert.match(recoveryAdmission({ ...limits, requested }, { availableBytes: 1000 }).reason, /floor/);
});
import { recoveryVolumes, volumeHealth } from '../src/lib/docker/recovery-volumes.mjs';
test('report inode, byte and quota exhaustion per volume without paths', async () => {
  const full = await recoveryVolumes({ logPath: '/private/task.log', probe: async () => ({ files: 50, ffree: 0, bavail: 1000000, bsize: 4096 }) });
  assert.deepEqual(
    full.map(v => v.reason),
    ['inodes', 'inodes', 'inodes']
  );
  assert.doesNotMatch(JSON.stringify(full), /private/);
  for (const code of ['ENOSPC', 'EDQUOT', 'EIO', 'EROFS']) {
    const result = await volumeHealth('/private', 0, async () => {
      throw Object.assign(new Error('sensitive'), { code });
    });
    assert.deepEqual(result, { reason: code });
  }
});

import { waitForRecoveryVolumes } from '../src/lib/docker/recovery-volumes.mjs';
test('recovery waits for every blocking filesystem and respects cancellation before launch', async () => {
  for (const stop of [false, true]) {
    let time = 0;
    const events = [],
      sessionInfo = { logPath: '/private/task.log' };
    const result = await waitForRecoveryVolumes({
      sessionInfo,
      runner: {
        checkDockerDiskSpace: async (_, options) => {
          assert.equal(options.requireRoot, true);
          return time ? { availableGiB: 2 } : null;
        },
      },
      minimumBytes: 2 ** 30,
      now: () => time,
      sleep: async ms => {
        time += ms;
        sessionInfo.stopRequestedByUser = stop;
      },
      notify: async e => events.push(e),
      probe: async () => ({ bsize: 4096, bavail: 1000, files: 8, ffree: time ? 8 : 0 }),
    });
    assert.equal(result.ok, !stop);
    assert.equal(events.length, 1);
    assert.match(events[0].reason, /state inodes, logs inodes, execution inodes, docker unknown.*Next check/);
    assert.doesNotMatch(events[0].reason, /private/);
  }
});

import { parseSessionStatusOutput } from '../src/lib/docker/isolation/parsers.mjs';
test('a docker-start recovery resets the cgroup counter for the same container and execution', () => {
  const observe = (task, number, event, kills = 1) => {
    const status = parseSessionStatusOutput(JSON.stringify({ uuid: 'execution', attempt: { number }, cgroupMemory: { oomKills: kills } }));
    return afterOom(task, { container: 'reused', event, execution: status.uuid, run: status.attemptNumber, kills: status.cgroupMemory.oomKills });
  };
  const first = observe(managedMemory({}, {}), 1, 'session/0');
  assert.equal(first.memoryPolicy.attempt, 1);
  const resumed = observe(JSON.parse(JSON.stringify(first)), 2, 'session/1');
  assert.equal(resumed.memoryPolicy.attempt, 2);
  assert.equal(observe(resumed, 2, 'session/2'), resumed);
  assert.equal(observe(resumed, 1, 'late', 3), resumed);
  assert.equal(observe(resumed, 3, 'session/2', 0), resumed);
});

test('a stopped container rechecks its own parent after a resize without using the old task cap', async () => {
  const id = 'b'.repeat(64);
  let parent = 4000,
    pid = 123,
    applied;
  const apply = memoryParents =>
    applyDockerContainerResourceLimits(
      'task',
      { memory: '50%' },
      {
        stopped: !pid,
        memoryParents,
        osImpl: { totalmem: () => 10000, availableParallelism: () => 2 },
        readDocker: async ([command]) => ({ info: '8000', inspect: pid + ' ' + id, exec: String(applied) })[command],
        readCgroup: async path => {
          if (path === '/proc/123/cgroup') return '0::/workers/' + id;
          if (path === '/sys/fs/cgroup/workers/memory.max' && parent) return String(parent);
          throw new Error('inaccessible');
        },
        runDocker: async args => {
          applied = Number(args[args.indexOf('--memory') + 1]);
          return { success: true };
        },
      }
    );
  const initial = await apply();
  assert.equal(initial.resolved.memoryBytes, 2000);
  pid = 0;
  parent = 6000;
  const saved = JSON.parse(JSON.stringify(initial.resolved.memoryParents));
  assert.equal((await apply({ ...saved, id: 'a'.repeat(64) })).success, false);
  const resumed = await apply(saved);
  assert.equal(resumed.resolved.memoryBytes, 3000);
  parent = 2000;
  assert.equal((await apply(resumed.resolved.memoryParents)).resolved.memoryBytes, 1000);
  parent = null;
  assert.equal((await apply(saved)).success, false);
  assert.equal(applied, 1000);
});

import { describeKillCause, findDiskFullMarker } from '../src/lib/sessions/kill/diagnostics.mjs';
import { killRecoveryHeadline } from '../src/lib/sessions/kill/recovery.mjs';

test('storage refusals distinguish quotas from volume exhaustion and omit private operands', () => {
  for (const [message, cause, code] of [
    ['EDQUOT: write /SECRET', 'disk-quota', 'EDQUOT'],
    ['cp: /SECRET: Disk quota exceeded', 'disk-quota', 'EDQUOT'],
    ['ENOSPC: write /SECRET', 'disk-full', 'ENOSPC'],
  ]) {
    const logText = '[2026-12-28T01:22:05Z] [ERROR] ' + message;
    const diagnosis = describeKillCause({ logText, exitCode: 1 });
    assert.equal(diagnosis.cause, cause);
    assert.match(diagnosis.summary, new RegExp(code));
    assert.doesNotMatch(JSON.stringify(diagnosis), /SECRET/);
    assert.notEqual(describeKillCause({ logText, exitCode: 0 }).cause, cause);
  }
  assert.match(killRecoveryHeadline('disk-quota'), /quota/);
});
test('nested command output and historical examples are not terminal disk evidence', () => {
  const nested = JSON.stringify({ type: 'item.completed', item: { exit_code: 0, aggregated_output: 'No space left on device' } });
  for (const text of [nested, '[STDERR] ' + nested, '[STDOUT] ENOSPC', 'grep ENOSPC example.txt', 'An earlier run reported no space left on device.']) {
    assert.equal(findDiskFullMarker(text), null);
    assert.equal(describeKillCause({ logText: text, exitCode: 137 }).cause, 'forced-kill');
  }
});

test('unknown or contradictory statfs counters never admit recovery', async () => {
  const good = { bsize: 4096, bavail: 1000, blocks: 2000, files: 8, ffree: 7 };
  for (const bad of [{ ffree: undefined }, { ffree: -1 }, { ffree: 9 }, { files: null }, { blocks: 999 }, { bavail: '1000' }, { bsize: 0 }]) {
    assert.equal((await volumeHealth('/state', 0, async () => ({ ...good, ...bad }))).reason, 'unknown', JSON.stringify(bad));
  }
  assert.equal((await volumeHealth('/state', NaN, async () => good)).reason, 'unknown');
  assert.equal((await volumeHealth('/state', 0, async () => ({ ...good, files: 0, ffree: 0 }))).reason, null);
  assert.equal(
    (
      await volumeHealth('/state', 0, async () => {
        throw null;
      })
    ).reason,
    'unknown'
  );
});

test('pending stop or aborted recovery during a successful disk probe denies launch', async () => {
  for (const abort of [true, false]) {
    const controller = new AbortController();
    const sessionInfo = {};
    const result = await waitForRecoveryVolumes({
      sessionInfo,
      signal: controller.signal,
      runner: {
        checkDockerDiskSpace: async () => {
          if (abort) controller.abort();
          else sessionInfo.stopPending = true;
          return { availableGiB: 2 };
        },
      },
      minimumBytes: 2 ** 30,
      probe: async () => ({ bsize: 4096, bavail: 1000, files: 8, ffree: 8 }),
    });
    assert.equal(result.ok, false);
  }
});
