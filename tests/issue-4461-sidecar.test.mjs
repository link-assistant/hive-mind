/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchTelegramSidecar } from '../src/orchestrator/lib/sidecar.mjs';

const name = 'hive-telegram-test';
const plan = { name, args: ['run', '--name', name], env: {} };
const old = 'a'.repeat(64);
const next = 'b'.repeat(64);
const conflict = id => Object.assign(new Error('Conflict'), { stderr: 'docker: Error response from daemon: Conflict. The container name "/' + name + '" is already in use by container "' + id + '".' });

function fixture({ remaining = 0, firstError, stopError, cancel = false, initial = 'running', changed = false } = {}) {
  let active = true;
  const calls = [];
  const run = async (exe, args) => {
    assert.equal(exe, 'docker');
    calls.push(args[0]);
    if (args[0] === 'ps') {
      assert.ok(args.includes('--all'));
      assert.ok(args.some(arg => arg.startsWith('label=io.github.link-assistant.hive-mind.telegram-sidecar=')));
      if (changed && calls.length > 1) return { stdout: next + ' ' + name + ' running\n' };
      return { stdout: next + ' unrelated running\n' + (remaining-- >= 0 ? old + ' ' + name + ' ' + (calls.length === 1 ? initial : 'exited') + '\n' : '') };
    }
    if (args[0] === 'stop') {
      assert.deepEqual(args, ['stop', old]);
      if (stopError) throw stopError;
      return {};
    }
    assert.deepEqual(args, plan.args);
    if (firstError) {
      const error = firstError;
      firstError = null;
      throw error;
    }
    return { stdout: next + '\n' };
  };
  return {
    calls,
    launch: () =>
      launchTelegramSidecar(plan, () => active, {
        run,
        delay: async () => {
          if (cancel) active = false;
        },
      }),
  };
}

test('wait for delayed auto-removal before starting the replacement', async () => {
  const { calls, launch } = fixture({ remaining: 2 });
  assert.equal(await launch(), next);
  assert.deepEqual(calls, ['ps', 'stop', 'ps', 'ps', 'ps', 'run']);
});

test('leave an exiting owner and a concurrent replacement alone', async () => {
  const exiting = fixture({ initial: 'removing' });
  assert.equal(await exiting.launch(), next);
  assert.deepEqual(exiting.calls, ['ps', 'ps', 'run']);
  const changed = fixture({ changed: true });
  await assert.rejects(changed.launch(), /owner changed/);
  assert.deepEqual(changed.calls, ['ps', 'stop', 'ps']);
  const fresh = fixture({ remaining: -1 });
  assert.equal(await fresh.launch(), next);
  assert.deepEqual(fresh.calls, ['ps', 'run']);
});

test('retry only a name reservation held by the stopped owner', async () => {
  const { calls, launch } = fixture({ firstError: conflict(old) });
  assert.equal(await launch(), next);
  assert.deepEqual(calls, ['ps', 'stop', 'ps', 'run', 'ps', 'run']);
  for (const error of [conflict(next), new Error('lost receipt')]) {
    const other = fixture({ firstError: error });
    await assert.rejects(other.launch(), e => e === error);
    assert.equal(other.calls.filter(c => c === 'run').length, 1);
  }
});

test('denial, shutdown or an unreleased name cannot launch a duplicate poller', async () => {
  const denied = fixture({ stopError: new Error('denied') });
  await assert.rejects(denied.launch(), /denied/);
  const closed = fixture({ remaining: 2, cancel: true });
  assert.equal(await closed.launch(), null);
  const stalled = fixture({ remaining: 100 });
  await assert.rejects(stalled.launch(), /removal/);
  for (const f of [denied, closed, stalled]) assert.ok(!f.calls.includes('run'));
});
