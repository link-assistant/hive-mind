/**
 * Issue #4261, section 3: a command-handoff container launched with `-e` env
 * is resumed by start-command <= 0.46.0 as a `docker-snapshot`, never with
 * `docker start`. Hive Mind must not announce "docker start: no snapshot
 * needed" for it, and the snapshot must go through the disk/queue guard.
 * @hive-mind-test-suite default
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { resumeKilledSessionInPlace, startCommandWillDockerStart, MIN_START_COMMAND_HANDOFF_WITH_ENV_DOCKER_START_VERSION } from '../src/session-kill-resume.in-place.lib.mjs';
import { RESUME_MODES } from '../src/isolation-runner.resume.lib.mjs';

const GIB = 1024 ** 3;
const URL = 'https://github.com/owner/repo/issues/1';
const info = { command: 'solve', args: [URL, '--tool', 'claude'], tool: 'claude', isolationBackend: 'docker', sessionId: 'c1', executionUuid: 'c1-uuid', containerFilesystemLastBytes: 2 * GIB };
const plan = { attempt: 1, command: { binary: 'solve', args: [URL, '--tool', 'claude', '--resume', 'abc'] } };

function runner({ freeGiB = 500, version = '0.46.0', result = null } = {}) {
  const calls = [];
  return {
    calls,
    getStartCommandVersion: async () => version,
    checkDockerContainerExists: async () => true,
    checkDockerDiskSpace: async () => (calls.push('disk'), { availableGiB: freeGiB }),
    inspectDockerTaskLaunch: async () => ({ commandHandoff: true, startGate: 'fail-closed' }),
    pruneStoppedContainerCaches: async () => (calls.push('prune'), { pruned: false, freedBytes: 0 }),
    resumeIsolatedSession: async () => (calls.push('resume'), result || { success: true, uuid: 'c1-uuid', mode: RESUME_MODES.DOCKER_SNAPSHOT, sessionName: 'c1-resume-1', previousSessionName: 'c1', snapshotImage: 'start-command-resume/c1:1' }),
    checkResumedDockerStartup: async () => ({ failed: false }),
    removeReplacedResumeOriginal: async () => ({ removed: true }),
  };
}

test('startCommandWillDockerStart: env-carrying handoff launches snapshot on every released start-command', () => {
  assert.equal(MIN_START_COMMAND_HANDOFF_WITH_ENV_DOCKER_START_VERSION, null);
  assert.equal(startCommandWillDockerStart({ launch: { commandHandoff: true }, version: '0.46.0' }), false);
  assert.equal(startCommandWillDockerStart({ launch: { commandHandoff: false }, launchCarriesEnv: false }), false);
  assert.equal(startCommandWillDockerStart({ launch: { commandHandoff: true }, launchCarriesEnv: false }), true);
  assert.equal(startCommandWillDockerStart({ launch: { commandHandoff: true }, version: '0.47.0', minVersion: '0.47.0' }), true);
  assert.equal(startCommandWillDockerStart({ launch: { commandHandoff: true }, version: null, minVersion: '0.47.0' }), false);
});

test('a handoff container is announced and guarded as a snapshot, not as docker start', async () => {
  const fake = runner();
  const notices = [];
  let queued = 0;
  const queue = { run: async task => (queued++, task()) };
  const result = await resumeKilledSessionInPlace({ sessionName: 'c1', sessionInfo: info, plan, runner: fake, notify: async event => notices.push(event.reason || ''), snapshotGuard: { queue } });
  assert.equal(result.resumed, true);
  assert.equal(result.mode, RESUME_MODES.DOCKER_SNAPSHOT);
  assert.equal(queued, 1, 'the snapshot goes through the one-at-a-time queue');
  assert.ok(fake.calls.includes('disk'), 'free disk is checked before the commit');
  assert.ok(!fake.calls.includes('prune'), 'a handoff container is never started for pruning');
  assert.ok(!notices.some(reason => /docker start/i.test(reason)), `no false docker-start notice: ${JSON.stringify(notices)}`);
});

test('without disk headroom the handoff container is not snapshotted at all', async () => {
  const fake = runner({ freeGiB: 1 });
  const result = await resumeKilledSessionInPlace({ sessionName: 'c1', sessionInfo: info, plan, runner: fake, snapshotGuard: { queue: { run: task => task() }, waitMs: 0, pollMs: 1 } });
  assert.equal(result.resumed, false);
  assert.equal(result.reason, 'insufficient-disk');
  assert.ok(!fake.calls.includes('resume'));
});
