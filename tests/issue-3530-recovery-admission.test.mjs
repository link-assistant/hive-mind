/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { recoverKilledSession } from '../src/lib/sessions/kill/resume.mjs';
import { createSessionPauseControls } from '../src/lib/sessions/pause.mjs';

const url = 'https://github.com/owner/repo/pull/10';
function fixture() {
  const events = [];
  const sessionInfo = { command: 'solve', isolationBackend: 'screen', sessionId: 'old', url, args: [url], tool: 'claude' };
  const admission = {
    now: () => 100000,
    read: async () => ({ success: true, memory: { usedRatio: 0.2 } }),
    queue: {
      reserveStartSlot: async ({ tool }) => {
        events.push('reserve ' + tool);
        return { startReserved: true, releaseStartReservation: () => events.push('release') };
      },
    },
  };
  const run = info =>
    recoverKilledSession({
      sessionName: 'old',
      sessionInfo: info,
      killed: true,
      env: {},
      random: () => 0,
      sleep: async () => events.push('sleep'),
      recoveryAdmission: admission,
      runner: {
        generateSessionId: () => 'new',
        executeWithIsolation: async () => {
          events.push('launch');
          return { success: true };
        },
      },
      trackSession: () => events.push('track'),
      readLastSessionId: () => '48959e41-0000-4000-8000-000000000196',
    });
  return { events, sessionInfo, run, admission };
}
test('a memory recovery survives restart and waits for stable RAM and an atomic queue slot without spending an attempt', async () => {
  const { events, sessionInfo, run, admission } = fixture();
  assert.equal((await run(sessionInfo)).reason, 'recovery-pending');
  const restored = JSON.parse(JSON.stringify(sessionInfo));
  admission.now = () => 131000;
  admission.read = async () => ({ success: true, memory: { usedRatio: 0.99 } });
  assert.equal((await run(restored)).reason, 'recovery-pending');
  assert.deepEqual(events, []);
  admission.read = async () => ({ success: true, memory: { usedRatio: 0.1 } });
  admission.now = () => 162000;
  assert.equal((await run(restored)).reason, 'recovery-pending');
  admission.now = () => 193000;
  const reserve = admission.queue.reserveStartSlot;
  admission.queue.reserveStartSlot = async () => ({ startReserved: false, reason: 'CPU busy' });
  assert.equal((await run(restored)).reason, 'recovery-pending');
  assert.equal(restored.killRecoveryAttempts, undefined);
  admission.queue.reserveStartSlot = reserve;
  admission.now = () => 224000;
  assert.equal((await run(restored)).resumed, true);
  assert.equal((await run(restored)).resumed, true);
  assert.deepEqual(events, ['reserve claude', 'launch', 'track', 'release']);
  assert.equal(restored.killRecoveryAttempts, 1);
  assert.equal(restored.recoveryWait, undefined);
});
test('stop cancels pending recovery without stopping a dead container or launching a successor', async () => {
  const { sessionInfo, run, events } = fixture();
  sessionInfo.isolationBackend = 'docker';
  await run(sessionInfo);
  const activeSessions = new Map([['old', sessionInfo]]);
  const control = createSessionPauseControls({ activeSessions, sessionsInFlight: new Set(), getRunner: async () => ({}), findSession: () => ({ sessionName: 'old', sessionInfo }), persist: () => true });
  const result = await control.stopTrackedDockerSession('old');
  assert.equal(result.success, true);
  assert.equal((await run(sessionInfo)).reason, 'stopped-by-user');
  assert.deepEqual(events, []);
});
