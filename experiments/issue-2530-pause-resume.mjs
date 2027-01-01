/** With Docker and the pinned start-command on PATH: node experiments/issue-2530-pause-resume.mjs */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import console from 'node:console';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';
import { change, scopeMounts } from '../src/pressure/docker.mjs';
import { checkDockerLauncher } from '../src/lib/docker/daemon-preflight.mjs';
import * as runner from '../src/lib/docker/isolation/index.mjs';
import { createSessionStore } from '../src/lib/sessions/store.mjs';
import { createSessionPauseControls } from '../src/lib/sessions/pause.mjs';
import { TASK_PAUSE_MARKER } from '../src/lib/cli/tasks/pause-marker.mjs';

const run = promisify(execFile);
const docker = async args => (await run('docker', args)).stdout.trim();
const cli = async args => (await run('$', args)).stdout;
const name = randomUUID();
const containers = new Set([name]);
const root = await mkdtemp(join(tmpdir(), 'hive-pause-smoke-'));
process.env.START_TEMP_ROOT = root;
process.env.HIVE_MIND_STATE_DIR = join(root, 'bot');
process.env.HIVE_MIND_STOP_TIMEOUT_SECONDS = '60';
process.env.START_APP_FOLDER = join(root, 'state');
const script = 'ulimit -v 65536; mkdir -p /task; test -f /task/uncommitted || echo retained-work > /task/uncommitted; i=$(cat /task/progress 2>/dev/null || echo 0); trap "sleep 11; echo cleanup-complete; exit 143" TERM; while [ "$i" -lt 90 ]; do i=$((i+1)); echo "$i" > /task/progress; echo "progress=$i"; sleep 1; done';
const activeSessions = new Map();
const store = createSessionStore();
const persist = async (sessionName, info, replaceSessionName) => {
  assert.ok(await store.persist(sessionName, info, { replaceSessionName, confirm: true }), 'session checkpoint failed');
};
const controls = createSessionPauseControls({ activeSessions, sessionsInFlight: new Set(), findSession: id => ({ sessionName: id, sessionInfo: activeSessions.get(id) }), getRunner: async () => runner, persist });

async function until(read, predicate, description) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(500);
  }
  assert.fail(description);
}

function checked(result) {
  assert.equal(result.success, true, result.error);
  return result;
}

try {
  await docker(['pull', 'alpine:3.23']);
  const fixture = randomUUID();
  await mkdir(join(root, 'cache'));
  await mkdir(join(root, 'readonly'));
  const fixtureId = await docker(['create', '--name', fixture, '--label', 'start-command.uuid=' + fixture, '--mount', 'type=bind,source=' + join(root, 'cache') + ',target=/cache', '--mount', 'type=bind,source=' + join(root, 'readonly') + ',target=/readonly,readonly', 'alpine:3.23', 'true']);
  containers.add(fixtureId);
  const pools = [{ roles: ['mount.cache'] }, { roles: ['mount.readonly'] }];
  const sessions = [{ sessionName: fixture, sessionInfo: { executionUuid: fixture, observedContainerId: fixtureId } }];
  assert.ok(await scopeMounts(pools, sessions, { 'mount.cache': [join(root, 'cache')], 'mount.readonly': [join(root, 'readonly')] }));
  assert.deepEqual([...pools[0].writers], [fixture]);
  assert.equal(pools[1].writers.size, 0);
  console.log('Dedicated Docker mount ownership verified.');
  const preflight = await checkDockerLauncher(process.env);
  assert.equal(preflight, null, preflight ?? 'Docker launcher readiness');
  const startTime = new Date();
  console.log(await cli(['--isolated', 'docker', '--image', 'alpine:3.23', '--shell', 'sh', '--detached', '--keep-container', '--memory', '64m', '--memory-swap', '64m', '--cpus', '0.2', '--session-id', name, '--session', name, '--', 'sh', '-c', script]));
  const status = await runner.querySessionStatus(name);
  const target = { name, execution: status.uuid, containerId: await docker(['inspect', '--format', '{{.Id}}', name]) };
  activeSessions.set(name, { sessionId: name, executionUuid: status.uuid, observedContainerId: target.containerId, isolationBackend: 'docker', command: 'sh', args: ['-c', script], logPath: status.logPath, startTime, containerResourceLimits: { memoryBytes: 64 * 1024 * 1024, cpuCores: 0.2 } });
  await persist(name, activeSessions.get(name));
  const pid = async () => Number(await docker(['inspect', '--format', '{{.State.Pid}}', name]));
  const log = () => docker(['logs', name]);
  await until(log, value => value.includes('progress=1'), 'task never started');
  const originalPid = await pid();
  assert.ok(originalPid > 0);
  assert.match(await cli(['--cleanup-dry-run']), /No stale records found/u);

  // Verify the same immutable identity used by automatic pressure control.
  const receipts = [];
  const control = { current: () => true, persist: async outcome => receipts.push(outcome) };
  await assert.rejects(change({ ...target, execution: 'stale' }, true, control), /identity changed/);
  await change(target, true, control);
  const before = await log();
  await delay(1200);
  assert.equal(await log(), before);
  await change(target, false, control);
  await until(log, value => value !== before, 'pressure unpause did not restore progress');
  assert.deepEqual(receipts, ['pending', 'confirmed', 'pending', 'confirmed']);
  assert.equal(await pid(), originalPid);

  // Reproduce the externally paused task from the issue before testing the
  // Telegram control path. The real status probe must see the paused container.
  await docker(['pause', name]);
  assert.equal(checked(await controls.getDockerTaskControlState(name)).state, 'paused');
  const list = async () => JSON.parse(await cli(['--list', '--output-format', 'json'])).executions.find(record => record.uuid === status.uuid);
  assert.equal((await list()).paused, true);
  assert.match(await cli(['--cleanup-dry-run']), /No stale records found/u);
  const { stdout: report } = await run(process.execPath, [fileURLToPath(new URL('../src/hive-manager/task/report.mjs', import.meta.url))]);
  assert.equal(JSON.parse(report).counts.paused, 1);
  assert.equal(checked(await controls.pauseTrackedSession(name)).alreadyPaused, true);
  assert.match((await controls.resumeStoppedSession(name)).error, /\/unpause/);
  const frozenOutput = await log();
  await delay(1500);
  assert.equal(await log(), frozenOutput);
  assert.equal(await pid(), originalPid);
  checked(await controls.unpauseTrackedSession(name, { requestedBy: 'ci' }));
  await until(log, value => value !== frozenOutput, 'the process never continued');
  assert.equal(await pid(), originalPid);
  assert.notEqual((await list()).paused, true);
  assert.equal(checked(await controls.unpauseTrackedSession(name)).notPaused, true);
  console.log(`Docker freeze, no task output and unfreeze verified for PID ${originalPid}.`);

  checked(await controls.pauseTrackedSession(name, { requestedBy: 'ci', reason: 'stop from paused' }));

  const stopped = checked(await controls.stopTrackedDockerSession(name, { requestedBy: 'ci' }));
  assert.equal(stopped.delivered, true, stopped.warning);
  assert.equal(stopped.exited, true, stopped.warning);
  assert.ok(stopped.timings.grace >= 10000);
  assert.equal(activeSessions.get(name).stopRequestedByUser, true);
  assert.equal(await runner.inspectDockerContainerState(name), 'exited');
  assert.equal(await docker(['inspect', '--format', '{{.State.ExitCode}}', name]), '143');
  assert.match(await log(), /^cleanup-complete$/m);
  const [saved] = await store.load({ strict: true });
  assert.equal(saved.sessionInfo.observedContainerId, target.containerId);
  assert.equal(saved.sessionInfo.stopRequestedByUser, true);
  const resumed = checked(await controls.resumeStoppedSession(name));
  const next = resumed.sessionId;
  containers.add(next);
  const [adopted] = await store.load({ strict: true });
  assert.equal(adopted.sessionName, next);
  assert.equal(adopted.sessionInfo.stopResumeCount, 1);
  assert.equal(adopted.sessionInfo.explicitResumePending, undefined);
  assert.equal(adopted.sessionInfo.stopRequestedByUser, undefined);
  assert.equal(await docker(['exec', next, 'cat', '/task/uncommitted']), 'retained-work');
  await docker(['exec', next, 'test', '!', '-e', TASK_PAUSE_MARKER]);
  const limits = JSON.parse(await docker(['inspect', '--format', '{{json .HostConfig}}', next]));
  assert.equal(limits.Memory, 64 * 1024 * 1024);
  assert.equal(limits.NanoCpus, 200000000);
  const again = checked(await controls.stopTrackedDockerSession(next, { requestedBy: 'ci', force: true }));
  assert.ok(again.exited && again.delivered, JSON.stringify(again));
  assert.equal(await docker(['inspect', '--format', '{{.State.ExitCode}}', next]), '137');
  console.log('Explicit force on the resumed attempt verified.');
  console.log('Stop while frozen, cleanup beyond 10 seconds, retained filesystem resume, and CPU/RAM limits verified.');
} finally {
  for (const container of containers) await docker(['rm', '-f', container]).catch(() => {});
  await store.flush();
  await rm(root, { recursive: true, force: true });
}
