/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildKillCompletionSections } from '../src/lib/sessions/monitor/kill-sections.mjs';
import { classifyTaskFailure, memoryFailure } from '../src/lib/cli/tasks/failure-signature.mjs';
import { applyHostEvidence } from '../src/lib/sessions/monitor/host-boot.mjs';
import { restoreSessions } from '../src/lib/sessions/monitor/restore.mjs';
import { serializeSessionInfo } from '../src/lib/sessions/store.mjs';
import { hasMainOom } from '../src/recovery/oom.mjs';

const at = '2026-10-18T14:50:29.000Z';
const earlier = '2026-10-18T13:16:43.092Z';
const bootId = 'dc89e7dd' + '1'.repeat(24);
const next = '5'.repeat(32);
const restart = { exitCode: 137, status: 'oom-killed', exitReason: 'memory-exhaustion (cgroup-oom-killer)', oomKilled: true, cgroupMemory: { oomKills: 5 }, options: { exitEvidence: { daemonRestart: true } }, endTime: '2026-10-18T15:01:03.000Z' };
const task = () => ({ isolationBackend: 'docker', launchGate: { id: 'a'.repeat(64) }, startTime: '2026-10-18T06:28:35Z', oomEventObservedAt: earlier, hostHeartbeat: { bootId, at } });
const detected = '2026-10-18T15:02:00.000Z';
const diagnose = (sessionInfo, statusResult) => buildKillCompletionSections({ detectedAtMs: Date.parse(detected), sessionInfo, statusResult: applyHostEvidence(sessionInfo, statusResult, statusResult.exitCode), exitCode: statusResult.exitCode, status: statusResult.status });
test('launcher daemon restart beats sticky memory flags and stale exit reason across manager and monitor', async () => {
  assert.equal(memoryFailure(restart), false);
  assert.equal(hasMainOom(restart), false);
  assert.equal(classifyTaskFailure(restart, ''), 'daemon-restart');
  const report = await diagnose(task(), restart);
  assert.equal(report.diagnosis.cause, 'daemon-restart');
  assert.equal(report.endedAt, null);
  assert.equal(report.recordedAt, restart.endTime);
  assert.equal(report.detectedAt, detected);
  assert.match(report.sections.join(' '), /Docker daemon restart/);
  assert.equal((await diagnose({ ...task(), stopRequestedByUser: true }, restart)).stopped, true);
});

async function restore(tail, current = { bootId: next, bootTime: Date.parse('2026-10-18T15:00:00Z') }) {
  const persisted = [task(), task(), { ...task(), completionNotifiedAt: at }].map((sessionInfo, i) => ({ sessionName: String(i), sessionInfo }));
  const journal = async args =>
    args.includes('-k')
      ? Date.parse(earlier) / 1000 + ' kernel: oom-kill:task_memcg=/system.slice/docker-' + 'a'.repeat(64) + '.scope,task=blender,pid=1'
      : args.includes('--list-boots')
        ? JSON.stringify([
            { index: -1, boot_id: bootId },
            { index: 0, boot_id: next },
          ])
        : tail;
  await restoreSessions({ store: { load: async () => persisted }, hostBoot: current, journal, botStartTime: Date.parse(restart.endTime) / 1000 + 30 }, { activeSessions: new Map(), logEvent() {}, persistSessionSnapshot() {} });
  return persisted[0].sessionInfo;
}
test('shared hard reset takes precedence over daemon restart, survived OOM and old disk readings', async () => {
  const info = await restore('sshd[42]: routine activity');
  const report = await diagnose(info, { ...restart, exitCode: 255 });
  assert.equal(report.diagnosis.cause, 'host-reset');
  assert.equal(report.killed, true);
  assert.ok(report.diagnosis.summary.includes(at));
  assert.equal(report.detectedAt, detected);
  assert.match(report.diagnosis.summary, /2 running tasks/);
  assert.match(report.sections.join(' '), /blender.*survived/i);
  assert.doesNotMatch(report.sections.join(' '), /normal limits|forced kill/i);
  assert.deepEqual(serializeSessionInfo(info).hostHeartbeat, { bootId, at });
});
test('clean shutdown, missing journal and uptime-only boot change never imply a hard reset', async () => {
  for (const info of [await restore('systemd-shutdown[1]: syncing'), await restore(null), await restore(null, { bootTime: Date.parse(restart.endTime) })]) {
    assert.equal((await diagnose(info, { ...restart, exitCode: 255 })).diagnosis.cause, 'host-reboot');
  }
  const unchanged = await restore(null, { bootId, bootTime: Date.parse(restart.endTime) });
  assert.equal((await diagnose(unchanged, restart)).diagnosis.cause, 'daemon-restart');
  const old = await diagnose(await restore(null), { exitCode: 137, endTime: earlier, exitEvidence: { mainOom: true } });
  assert.equal(old.diagnosis.cause, 'out-of-memory');
});
