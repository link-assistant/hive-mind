/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stopFormalAiSidecar, FORMAL_AI_SIDECAR_CONTAINER_NAME } from '../src/lib/formal-ai/sidecar.mjs';
import { stopRouterSidecar } from '../src/lib/router/sidecar.mjs';
import { ROUTER_SIDECAR_CONTAINER_NAME } from '../src/lib/router/isolation.mjs';
import { runRouterMaintenanceTick } from '../src/lib/router/maintenance.mjs';
const id = 'a'.repeat(64);
for (const [name, stop] of [
  [ROUTER_SIDECAR_CONTAINER_NAME, stopRouterSidecar],
  [FORMAL_AI_SIDECAR_CONTAINER_NAME, stopFormalAiSidecar],
]) {
  async function fixture(t, mode) {
    const root = await mkdtemp(join(tmpdir(), 'stop-sidecar-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const env = { HIVE_MIND_STATE_DIR: root, HIVE_MIND_LOG_DIR: root };
    let status = 'running';
    const effects = [];
    const run = async (binary, args) => {
      const command = args[0];
      if (command === 'inspect') return { stdout: 'true|sidecar|sha256:id|running' };
      if (command === 'container' || command === 'network') {
        const resource = args.at(-1);
        if (command === 'network' || status === 'removed') throw Object.assign(new Error('absent'), { code: 1, stderr: 'Error: No such ' + command + ': ' + resource });
        return { stdout: JSON.stringify([id, '/' + name, mode === 'foreign' ? 'other' : 'sidecar', status, mode === 'race' && status !== 'running' ? '2026-12-29T00:00:00Z' : '2026-12-28T00:00:00Z']) };
      }
      if (command === 'stop') status = 'exited';
      if (['rm', 'stop'].includes(command)) effects.push(args);
      if (command === 'rm' && mode === 'lost') {
        status = 'removed';
        throw new Error('connection reset');
      }
      return { stdout: command === 'logs' ? 'log' : id };
    };
    return { effects, invoke: () => stop({ run, env }) };
  }
  test(name + ' cannot report removal after an acknowledged no-op', async t => {
    const { invoke } = await fixture(t, 'noop');
    await assert.rejects(invoke, /remov/i);
  });
  test(name + ' avoids a foreign container and preserves a changed generation', async t => {
    for (const mode of ['foreign', 'race']) {
      const { invoke, effects } = await fixture(t, mode);
      await assert.rejects(invoke);
      assert.equal(effects.length, mode === 'foreign' ? 0 : 1);
    }
  });
  test(name + ' reconciles a lost acknowledgement by ID without replay', async t => {
    const { invoke, effects } = await fixture(t, 'lost');
    assert.equal((await invoke()).stopped, true);
    assert.deepEqual(
      effects.map(args => args.at(-1)),
      [id, id]
    );
    assert.ok(!effects.flat().includes('--force'));
  });
}
test('router maintenance retains a sanitized failure when the diagnostic sink fails too', async () => {
  const canary = 'ghp_' + 'Z'.repeat(36);
  const result = await runRouterMaintenanceTick({
    verbose: true,
    stopIdle: async () => {
      throw new Error('denied ' + canary);
    },
    log: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(result.idle.stopped, false);
  assert.ok(result.errors.length > 0);
  assert.ok(!JSON.stringify(result).includes(canary));
});

import { removeSidecarNetwork } from '../src/lib/docker/sidecar-removal.mjs';
test('remove only the empty private network by ID and require absence after a lost reply', async () => {
  for (const mode of ['busy', 'foreign', 'lost', 'noop', 'partial']) {
    let attempts = 0;
    const run = async (_, args) => {
      if (args[1] === 'rm') {
        assert.equal(args.at(-1), id);
        attempts++;
        if (mode === 'lost') throw new Error('disconnected');
        return { stdout: id };
      }
      if (attempts && mode === 'lost') throw Object.assign(new Error('absent'), { code: 1, stderr: 'Error response from daemon: network ' + args.at(-1) + ' not found' });
      return { killed: mode === 'partial', stdout: JSON.stringify([id, 'test', 'network', mode !== 'foreign', mode === 'busy' ? 1 : 0]) };
    };
    const remove = () => removeSidecarNetwork({ run, label: 'test', network: 'test' });
    if (mode === 'busy') assert.match(await remove(), /retained/);
    else if (mode === 'lost') assert.match(await remove(), /disconnected/);
    else await assert.rejects(remove);
    assert.equal(attempts, ['lost', 'noop'].includes(mode) ? 1 : 0);
  }
});
