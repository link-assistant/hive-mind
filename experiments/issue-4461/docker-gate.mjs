// CI uses disposable containers with no bind mounts, network or credentials.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { dockerLaunchGate } from '../../src/lib/docker/isolation/gate-control.mjs';
import { buildDockerStartGatedCommand } from '../../src/lib/docker/isolation/start-gate.mjs';
import { copyDockerGitConfig } from '../../src/lib/docker/isolation/git-config.mjs';

const exec = promisify(execFile);
const docker = async (...args) => (await exec('docker', args)).stdout.trim();
const mark = () => {};
for (const mode of ['fix', 'solve']) {
  for (const scenario of ['delayed', 'expired', 'cancelled', 'unwritable', 'lost-ack']) {
    test(mode + ' ' + scenario, { timeout: 45000 }, async t => {
      const sessionId = randomUUID();
      const token = randomBytes(16).toString('hex');
      const task = "sh -c 'git config --file /tmp/config --list && echo " + mode + "'";
      const wrapper = buildDockerStartGatedCommand(task, sessionId, { token, failClosed: true });
      const command = scenario === 'expired' ? wrapper.replace('-lt 3000', '-lt 2') : wrapper;
      const id = await docker('run', '--detach', '--name', sessionId, '--network=none', '-e', 'HIVE_SETUP_ID=' + token, 'node:24-bookworm', 'sh', '-c', command);
      t.after(() => docker('rm', '-f', id));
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
      } else {
        assert.equal(await gate.ready(options), id);
        if (scenario === 'delayed') await delay(1500);
        assert.equal(await docker('logs', id), '');
        if (scenario === 'unwritable') {
          await assert.rejects(copyDockerGitConfig(id, { source: null, target: '/proc/hive-mind-config' }));
        } else if (scenario === 'cancelled') {
          assert.equal(await gate.release({ ...options, stopPending: () => true }), false);
        } else {
          await copyDockerGitConfig(id, { source: null, target: '/tmp/config' });
          assert.equal(await gate.release(options), true);
          assert.equal(await docker('wait', id), '0');
          assert.equal(await docker('logs', id), mode);
          return;
        }
        await docker('kill', id);
      }
      assert.doesNotMatch(await docker('logs', id), new RegExp('^' + mode + '$', 'mu'));
    });
  }
}
