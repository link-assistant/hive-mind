// CI uses disposable containers with no bind mounts, network or credentials.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { dockerLaunchGate, observeLaunchGate } from '../../src/lib/docker/isolation/gate-control.mjs';
import { buildDockerStartGatedCommand } from '../../src/lib/docker/isolation/start-gate.mjs';
import { copyDockerGitConfig } from '../../src/lib/docker/isolation/git-config.mjs';

const exec = promisify(execFile);
const docker = async (...args) => (await exec('docker', args)).stdout.trim();
const mark = () => {};
for (const mode of ['fix', 'solve']) {
  for (const scenario of ['fast', 'delayed', 'expired', 'cancelled', 'unwritable', 'lost-ack', 'parent-lost', 'entry-failed']) {
    test(mode + ' ' + scenario, { timeout: 45000 }, async t => {
      const sessionId = randomUUID();
      const token = randomBytes(16).toString('hex');
      const task = scenario === 'entry-failed' ? 'missing-hive-test-command' : 'node --import /tmp/task-exec.mjs -e \'console.log("' + mode + '")\'';
      const wrapper = buildDockerStartGatedCommand(task, sessionId, { token, failClosed: true });
      const command = ['expired', 'parent-lost'].includes(scenario) ? wrapper.replace('-lt 3000', scenario === 'expired' ? '-lt 2' : '-lt 30') : wrapper;
      const id = await docker('run', '--detach', '--name', sessionId, '--network=none', '-e', 'HIVE_SETUP_ID=' + token, '-e', 'HIVE_MIND_PARENT_SESSION_ID=' + sessionId, 'node:24-bookworm', 'sh', '-c', command);
      t.after(() => docker('rm', '-f', id));
      const observe = () => observeLaunchGate(sessionId, { id, token });
      const gate = dockerLaunchGate({
        sessionId,
        token,
        run: async args => {
          const output = await docker(...args);
          if (scenario === 'lost-ack' && args[2] === 'ln') throw new Error('response lost');
          return output;
        },
      });
      const options = { mark, launchResult: () => undefined };
      if (scenario === 'expired') {
        assert.equal(await docker('wait', id), '124');
        await assert.rejects(gate.ready(options), /exited/);
        assert.equal(await observe(), 'expired');
      } else {
        assert.equal(await gate.ready(options), id);
        if (scenario === 'delayed') await delay(1500);
        assert.equal(await docker('logs', id), '');
        if (scenario === 'parent-lost') {
          assert.equal(await docker('wait', id), '124');
          assert.equal(await observe(), 'expired');
          assert.equal(await docker('logs', id), '');
          return;
        }
        if (scenario === 'unwritable') {
          await assert.rejects(copyDockerGitConfig(id, { source: null, target: '/proc/hive-mind-config' }));
        } else if (scenario === 'cancelled') {
          assert.equal(await gate.release({ ...options, stopPending: () => true }), false);
        } else {
          await docker('cp', 'src/lib/docker/isolation/task-exec.mjs', id + ':/tmp/task-exec.mjs');
          await copyDockerGitConfig(id, { source: null, target: '/tmp/config' });
          assert.equal(await docker('exec', id, 'git', 'config', '--file', '/tmp/config', '--list'), '');
          assert.equal(await gate.release(options), true);
          if (scenario === 'entry-failed') {
            assert.equal(await docker('wait', id), '127');
            assert.equal(await observe(), 'accepted');
            return;
          }
          assert.equal(await docker('wait', id), '0');
          assert.equal(await observe(), 'executed');
          assert.equal(await docker('logs', id), mode);
          return;
        }
        await docker('kill', id);
      }
      assert.doesNotMatch(await docker('logs', id), new RegExp('^' + mode + '$', 'mu'));
    });
  }
}

test('the same worker verifies the automatic cap, a recovery step and static rollback before entry', { timeout: 90000 }, async t => {
  const { applyDockerContainerResourceLimits } = await import('../../src/lib/docker/container-resource-limits.mjs');
  const { managedMemory, afterOom, guardedResume } = await import('../../src/lib/docker/task-memory.mjs');
  // Never induce actual pressure. Exercise Docker update and the in-worker
  // guard with a synthetic kill record while the only live process sleeps.
  const id = await docker('run', '--detach', '--network=none', 'node:24-bookworm', 'sleep', '120');
  t.after(() => docker('rm', '-f', id));
  const initial = managedMemory({}, {});
  const retry = afterOom(initial, { container: id, kills: 1, event: 'fixture' });
  const rollback = managedMemory({}, { TELEGRAM_CONTAINER_MEMORY: '25%' });
  let prior;
  for (const request of [initial, retry, rollback]) {
    const { success, error, resolved } = await applyDockerContainerResourceLimits(id, request);
    assert.equal(success, true, error);
    const { capacityBytes, memoryBytes } = resolved;
    const desired = Math.floor((capacityBytes * parseFloat(request.memory)) / 100);
    assert.ok(memoryBytes <= desired && desired - memoryBytes < 65536);
    const entry = 'printf "%s" "$HIVE_TASK_CAPACITY"';
    const run = limit => docker('exec', id, 'sh', '-c', guardedResume(entry, limit, capacityBytes, Boolean(request.memoryPolicy)));
    assert.equal(await run(memoryBytes), String(capacityBytes));
    if (prior) {
      assert.ok(memoryBytes < prior);
      await assert.rejects(run(prior), err => err.code === 125 && !err.stdout);
    }
    prior = memoryBytes;
  }
});
