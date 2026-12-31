/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readProbeHealth } from '../src/hive-manager/task/lib/probe-health.mjs';
import { recordResource, resourceHealth } from '../src/lib/resources/health.mjs';
import { observeWork, probeHealth } from '../src/lib/runtime/probe-deadline.mjs';

test('a successful load or CPU sample cannot clear an unrelated memory outage', () => {
  const denied = Object.assign(new Error('PRIVATE'), { code: 'EACCES' });
  recordResource('docker', '/proc/meminfo', denied, false, 20);
  recordResource('docker', '/proc/loadavg', null, false, 21);
  recordResource('docker', '/proc/stat', null, false, 22);
  recordResource('docker', 'snapshot-PRIVATE', denied, false, 23);
  const resources = resourceHealth();
  const sample = readProbeHealth({ health: JSON.stringify({ sampledAt: 24, degraded: false, resources }) }, 25);
  assert.equal(sample.resources.find(row => row.probe === 'meminfo')?.code, 'EACCES');
  assert.doesNotMatch(JSON.stringify(resources), /PRIVATE/);
  recordResource('docker', '/proc/meminfo', null, false, 26);
  assert.equal(resourceHealth().find(row => row.probe === 'meminfo').lastSuccess, 26);
});

test('manager preserves late, cancelled and failed delivery, membership and quota observations', () => {
  for (const operation of ['Telegram poll', 'Telegram authorized history', 'Telegram channel updates', 'Telegram account updates', 'stage Telegram upload', 'getChatAdministrators', 'getChatMemberCount', 'getChatMember', 'GitHub quota', 'verify Telegram notice', 'deliver notice', 'verify effect', 'apply effect', 'verify receipt', 'docker container', 'disk limit snapshot']) {
    const finish = observeWork(operation);
    const raw = probeHealth();
    const pending = readProbeHealth({ health: JSON.stringify(raw) }, raw.sampledAt + 121000);
    assert.equal(pending.pending[0]?.operation, operation);
    assert.equal(pending.degraded, true);
    finish('timeout');
    observeWork(operation)('cancelled');
    const after = readProbeHealth({ health: JSON.stringify(probeHealth()) });
    assert.equal(after.last[operation]?.outcome, 'cancelled');
    assert.equal(after.failures.at(-1)?.operation, operation);
  }
});

test('invalid and future observation clocks cannot make a stale monitor appear healthy', () => {
  for (const pending of [[{ operation: 'monitor' }], [{ operation: 'monitor', since: 101 }], [{ operation: 'monitor', ageMs: -10 }]]) {
    assert.equal(readProbeHealth({ health: JSON.stringify({ sampledAt: 100, degraded: false, pending }) }, 100)?.degraded, true);
  }
});
