/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { configureWorkingSession, forceKillActiveChildren, resetWorkingSession } from '../src/lib/sessions/working-session.mjs';

test('forced shutdown reports forwarding failures without claiming a child exit or exposing diagnostics', async t => {
  const logs = [];
  let delivered = 0;
  configureWorkingSession({ enabled: true, log: message => logs.push(message) });
  const listeners = [
    function findActiveRunners() {
      throw Object.assign(new Error('private'), { code: 'EPERM' });
    },
    async function handleSigintExit() {
      throw new Error('private');
    },
    function forwardSigintToRunners() {
      delivered++;
    },
  ];
  const before = process.listenerCount('SIGINT');
  t.after(() => {
    for (const listener of listeners) process.removeListener('SIGINT', listener);
    resetWorkingSession();
  });
  for (const listener of listeners) process.on('SIGINT', listener);
  assert.equal(forceKillActiveChildren(), 3);
  await setImmediate();
  assert.equal(delivered, 1);
  assert.equal(process.listenerCount('SIGINT'), before + listeners.length);
  assert.equal(logs.filter(line => line.includes('forwarding failed')).length, 2);
  assert.match(logs.join(' '), /EPERM/);
  assert.doesNotMatch(logs.join(' '), /private|force-killing 3 active/);
});
