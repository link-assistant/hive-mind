/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { attachChildExitHandlers, describeChildExit } from '../src/lib/runtime/child-exit.mjs';
import { interruptibleSleep, markShutdownInProgress, resetShutdownStateForTests } from '../src/lib/runtime/interruptible-sleep.mjs';

function observe(pid) {
  const child = Object.assign(new EventEmitter(), { pid });
  const results = [];
  const logs = [];
  attachChildExitHandlers({ child, command: 'solve', label: 'worker', log: async message => logs.push(message), onExit: result => results.push(result) });
  return { child, results, logs };
}

test('an absent exit status never completes a worker successfully', () => {
  const { child, results, logs } = observe(123);
  child.emit('close', null, null);
  assert.equal(results[0].exitCode, 1);
  assert.match(logs[0], /without a status code/);
  assert.match(describeChildExit({ command: 'solve', signal: 'SIGKILL' }), /unknown/i);
});

test('spawn error followed by close has one final outcome', () => {
  const { child, results } = observe();
  const error = new Error('spawn ENOENT');
  child.emit('error', error);
  child.emit('close', -2, null);
  assert.deepEqual(results, [{ exitCode: 1, code: null, signal: null, error }]);
});

test('a failed signal to a running process does not release the workspace', () => {
  const { child, results } = observe(123);
  const error = new Error('kill EPERM');
  child.emit('error', error);
  assert.equal(results.length, 0);
  child.emit('close', null, 'SIGKILL');
  assert.deepEqual(results, [{ exitCode: 1, code: null, signal: 'SIGKILL', error }]);
});

test('in-flight sleeps share listeners and wake on explicit shutdown', async t => {
  t.after(resetShutdownStateForTests);
  const listeners = process.listenerCount('SIGTERM');
  const waits = Array.from({ length: 4 }, () => interruptibleSleep(250));
  const active = process.listenerCount('SIGTERM');
  markShutdownInProgress('SIGTERM');
  const values = await Promise.all(waits);
  assert.ok(values.every(value => value.interrupted));
  assert.equal(active, listeners + 1);
  assert.equal(process.listenerCount('SIGTERM'), listeners);
});
