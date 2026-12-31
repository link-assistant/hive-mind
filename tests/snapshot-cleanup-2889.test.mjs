/**
 * Issue #2889, second part: copy-free `docker start` resumes, cache pruning
 * before a snapshot, removal of the replaced original and of obsolete
 * snapshot images, and Telegram notices for every stage.
 * @hive-mind-test-suite default
 */
import { buildDockerStartGatedCommand } from '../src/lib/docker/isolation/start-gate.mjs';
import { snapshotDocker, imageId, originalId } from './helpers/snapshot-docker.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resumeKilledSessionInPlace } from '../src/lib/sessions/kill/resume.in-place.mjs';
import { recoverKilledSession } from '../src/lib/sessions/kill/resume.mjs';
import { RESUME_MODES } from '../src/lib/docker/isolation/resume.mjs';
import { createSnapshotQueue } from '../src/lib/sessions/kill-recovery-snapshot-guard.mjs';
import { applyDockerTaskContainerCompletionAction, buildDockerTaskContainerCompletionAction } from '../src/lib/sessions/monitor/index.mjs';
import { CACHEDIR_TAG_SIGNATURE, buildSnapshotCachePruneScript, describeDockerTaskLaunch, parseSnapshotCachePruneOutput, pruneStoppedContainerCaches, removeReplacedResumeOriginal, removeSnapshotImages, snapshotImagesForContainer } from '../src/lib/sessions/kill-recovery-snapshot-cleanup.mjs';

const GIB = 1024 ** 3;
const URL = 'https://github.com/link-assistant/router/issues/727';
const HANDOFF = ['sh', '-c', 'p=$1; shift; if [ -f "$p" ]; then exec sh "$p"; fi; exec "$@"', 'start-command-handoff', '/.start-command-resume-c1'];
const FAIL_CLOSED_GATE = `gate='/tmp/hive-mind-disk-baseline-c1'; while [ ! -e "$gate" ]; do sleep 0.1; done; rm -f "$gate"; exec 'solve' '${URL}'`;
const TIMED_GATE = `gate='/tmp/hive-mind-disk-baseline-c1'; i=0; while [ ! -e "$gate" ] && [ "$i" -lt 300 ]; do i=$((i+1)); sleep 0.1; done; rm -f "$gate"; exec 'solve' '${URL}'`;
const info = (name, layerGiB = 31) => ({ command: 'solve', args: [URL, '--tool', 'codex'], tool: 'codex', isolationBackend: 'docker', sessionId: name, executionUuid: `${name}-uuid`, containerFilesystemLastBytes: layerGiB * GIB });
const plan = { attempt: 1, command: { binary: 'solve', args: [URL, '--tool', 'codex', '--resume', 'thread'] } };

function fakeRunner({ launch = null, mode = RESUME_MODES.DOCKER_SNAPSHOT, freeGiB = 500, startupFailed = false, prunedBytes = 0 } = {}) {
  const calls = [];
  return {
    calls,
    checkDockerContainerExists: async () => true,
    checkDockerDiskSpace: async () => {
      calls.push('disk');
      return { availableGiB: freeGiB };
    },
    inspectDockerTaskLaunch: async name => {
      calls.push(`inspect ${name}`);
      return launch;
    },
    pruneStoppedContainerCaches: async name => {
      calls.push(`prune ${name}`);
      return { pruned: prunedBytes > 0, freedBytes: prunedBytes, paths: ['/tmp/ws/target'], reason: null };
    },
    resumeIsolatedSession: async identifier => {
      calls.push(`resume ${identifier}`);
      const name = identifier.replace(/-uuid$/, '');
      return mode === RESUME_MODES.DOCKER_START ? { success: true, uuid: identifier, mode, sessionName: name, previousSessionName: null, snapshotImage: null } : { success: true, uuid: identifier, mode, sessionName: `${name}-resume-1`, previousSessionName: name, snapshotImage: `start-command-resume/${name}:1` };
    },
    checkResumedDockerStartup: async () => ({ failed: startupFailed, exitCode: startupFailed ? 127 : null, error: startupFailed ? 'exited with code 127' : null }),
    cleanupFailedResumeSnapshot: async () => ({ success: true }),
    removeReplacedResumeOriginal: async (result, { originalName }) => {
      calls.push(`remove-original ${originalName}`);
      return { removed: true, error: null };
    },
  };
}

test('launch inspection: start-command handoff and the Hive Mind start gate are recognized', () => {
  assert.deepEqual(describeDockerTaskLaunch([...HANDOFF, 'sh', '-c', FAIL_CLOSED_GATE]), { commandHandoff: true, startGate: 'fail-closed' });
  assert.deepEqual(describeDockerTaskLaunch(['sh', '-c', TIMED_GATE]), { commandHandoff: false, startGate: 'timed' });
  assert.deepEqual(describeDockerTaskLaunch(['sh', '-c', `exec 'solve' '${URL}'`]), { commandHandoff: false, startGate: null });
  assert.equal(describeDockerTaskLaunch(null), null);
});

test('a container with a command handoff resumes with docker start: no queue, no disk wait, no prune', async () => {
  const runner = fakeRunner({ launch: { commandHandoff: true, startGate: 'fail-closed' }, mode: RESUME_MODES.DOCKER_START, freeGiB: 1 });
  const notices = [];
  let queued = 0;
  const queue = { run: async task => (queued++, task()) };
  const result = await resumeKilledSessionInPlace({ sessionName: 'c1', sessionInfo: info('c1'), plan, runner, notify: async event => notices.push(event), snapshotGuard: { queue } });
  assert.equal(result.resumed, true);
  assert.equal(result.mode, RESUME_MODES.DOCKER_START);
  assert.equal(queued, 0);
  assert.ok(!runner.calls.includes('disk'));
  assert.ok(!runner.calls.some(call => call.startsWith('prune') || call.startsWith('remove-original')));
  assert.ok(notices.some(event => /Waiting for launch confirmation/i.test(event.reason || '')));
  assert.ok(!notices.some(event => /docker start.*no snapshot/i.test(event.reason || '')));
});

test('a legacy fail-closed container is pruned before the snapshot and the freed space counts', async () => {
  // 31 GiB layer, 40 GiB free: 72 GiB needed before pruning, 22 GiB after.
  const runner = fakeRunner({ launch: { commandHandoff: false, startGate: 'fail-closed' }, freeGiB: 40, prunedBytes: 25 * GIB });
  const notices = [];
  const result = await resumeKilledSessionInPlace({ sessionName: 'c1', sessionInfo: info('c1', 31), plan, runner, notify: async event => notices.push(event), snapshotGuard: { queue: createSnapshotQueue(), waitMs: 0 } });
  assert.equal(result.resumed, true);
  assert.ok(runner.calls.indexOf('prune c1') < runner.calls.indexOf('resume c1-uuid'));
  assert.ok(notices.some(event => /Removed 25\.0 GiB of regenerable build caches/.test(event.reason || '')));
  assert.ok(notices.some(event => /^Snapshotting 6\.0 GiB of c1/.test(event.reason || '')));
});

test('a timed-gate container is never started for pruning', async () => {
  const runner = fakeRunner({ launch: { commandHandoff: false, startGate: 'timed' } });
  await resumeKilledSessionInPlace({ sessionName: 'c1', sessionInfo: info('c1', 2), plan, runner, snapshotGuard: { queue: createSnapshotQueue() } });
  assert.ok(!runner.calls.some(call => call.startsWith('prune')));
  const run = async () => assert.fail('docker must not run');
  const skipped = await pruneStoppedContainerCaches('c1', { launch: { commandHandoff: false, startGate: 'timed' }, run });
  assert.equal(skipped.pruned, false);
  assert.match(skipped.reason, /original task/);
  const handoff = await pruneStoppedContainerCaches('c1', { launch: { commandHandoff: true, startGate: 'fail-closed' }, run });
  assert.equal(handoff.pruned, false);
});

test('the snapshot stage is reported in Telegram with its size, only when measured', async () => {
  const notices = [];
  const runner = fakeRunner({ freeGiB: 100 });
  await resumeKilledSessionInPlace({ sessionName: 'c1', sessionInfo: info('c1', 12), plan, runner, notify: async event => notices.push(event), snapshotGuard: { queue: createSnapshotQueue() } });
  assert.ok(notices.some(event => event.phase === 'launching' && /^Snapshotting 12\.0 GiB of c1 \(100\.0 GiB free, 34\.0 GiB needed\)/.test(event.reason || '')));
  const unmeasured = [];
  await resumeKilledSessionInPlace({ sessionName: 'c2', sessionInfo: { ...info('c2'), containerFilesystemLastBytes: undefined }, plan, runner: { ...fakeRunner(), checkDockerDiskSpace: async () => null }, notify: async event => unmeasured.push(event), snapshotGuard: { queue: createSnapshotQueue(), waitMs: 0 } });
  assert.ok(!unmeasured.some(event => /^Snapshotting c2 \(size not measured\)/.test(event.reason || '')));
});

test('the replaced original is removed only after the snapshot container started', async () => {
  const ok = fakeRunner();
  const result = await resumeKilledSessionInPlace({ sessionName: 'c1', sessionInfo: info('c1', 1), plan, runner: ok, snapshotGuard: { queue: createSnapshotQueue() } });
  assert.equal(result.originalRemoved, true);
  assert.ok(ok.calls.includes('remove-original c1'));
  const failed = fakeRunner({ startupFailed: true });
  await resumeKilledSessionInPlace({ sessionName: 'c1', sessionInfo: info('c1', 1), plan, runner: failed, snapshotGuard: { queue: createSnapshotQueue() } });
  assert.ok(!failed.calls.some(call => call.startsWith('remove-original')));
});

test('removeReplacedResumeOriginal removes only the confirmed original, without force', async () => {
  const result = { uuid: 'exec', mode: 'docker-snapshot', sessionName: 'c1-resume-1', previousSessionName: 'c1', snapshotImage: 'start-command-resume/c1:1' };
  const { run, actions } = snapshotDocker(result);
  const options = { originalName: 'c1', originalId, executionUuid: 'exec', run };
  for (const scenario of [{ changed: 'A /tmp/work/.git/refs/heads/task' }, { source: { id: 'f'.repeat(64) } }, { replacement: { uuid: 'other' } }, { replacement: { state: 'created' } }, { restarted: true }]) {
    const docker = snapshotDocker(result, scenario);
    assert.equal((await removeReplacedResumeOriginal(result, { ...options, run: docker.run })).removed, false);
    assert.deepEqual(docker.actions, []);
  }
  assert.equal((await removeReplacedResumeOriginal(result, options)).removed, true);
  assert.deepEqual(actions, [['rm', '--', originalId]]);
  for (const bad of [
    { ...result, mode: 'docker-start' },
    { ...result, previousSessionName: 'other' },
    { ...result, sessionName: 'c1' },
  ]) {
    assert.equal((await removeReplacedResumeOriginal(bad, options)).removed, false);
  }
  assert.equal(actions.length, 1);
});

test('snapshot images of a finished task are derived from the container chain and removed', async () => {
  assert.deepEqual(snapshotImagesForContainer('Abc-resume-1-resume-2'), ['start-command-resume/abc-resume-1:2', 'start-command-resume/abc:1']);
  assert.deepEqual(snapshotImagesForContainer('abc'), []);
  const calls = [];
  const run = async (cmd, args, options) => {
    assert.ok(options.timeout > 0 && options.timeout <= 10000);
    if (args[1] === 'inspect') return { stdout: JSON.stringify([args.at(-1).endsWith(':1') ? 'sha256:' + originalId : imageId, [args.at(-1)], 'exec']) };
    calls.push(args.join(' '));
    if (args.at(-1) !== imageId) throw Object.assign(new Error('conflict'), { stderr: 'image is being used by stopped container' });
    return { stdout: 'Deleted: ' + imageId };
  };
  const removed = await removeSnapshotImages(['start-command-resume/abc-resume-1:2', 'start-command-resume/abc:1', 'konard/hive-mind:2.37.0', 'start-command-resume/abc:1'], { run, executionUuid: 'exec' });
  assert.deepEqual(calls, ['image rm -- ' + imageId, 'image rm -- sha256:' + originalId]);
  assert.deepEqual(removed.removed, ['start-command-resume/abc-resume-1:2']);
  assert.equal(removed.retained[0].image, 'start-command-resume/abc:1');
});

test('image tag reuse, ambiguous ownership and lost deletion receipts leave cleanup unconfirmed', async () => {
  const image = 'start-command-resume/abc:1';
  for (const entry of [[imageId, [image], 'other'], [imageId, [image, 'keep:1'], 'exec'], [imageId, ['other'], 'exec'], ['sha256:abc', [image], 'exec'], null]) {
    const removals = [];
    const run = async (_, args) => {
      if (args[1] !== 'inspect') removals.push(args);
      return { stdout: JSON.stringify(entry) };
    };
    const result = await removeSnapshotImages([image], { run, executionUuid: 'exec' });
    assert.deepEqual(removals, []);
    assert.deepEqual(result.removed, []);
    assert.equal(result.retained[0].image, image);
  }
  for (const receipt of [{ stdout: '' }, { stdout: 'Untagged: ' + image }, { stdout: 'Deleted: ' + imageId, stderr: 'failed' }]) {
    const run = async (_, args) => (args[1] === 'inspect' ? { stdout: JSON.stringify([imageId, [image], 'exec']) } : receipt);
    const result = await removeSnapshotImages([image], { run, executionUuid: 'exec' });
    assert.deepEqual(result.removed, []);
    assert.equal(result.retained[0].image, image);
  }
});

test('the completion action lists the snapshot images to remove with the container', () => {
  const action = buildDockerTaskContainerCompletionAction({ sessionName: 'abc', sessionInfo: { isolationBackend: 'docker', sessionId: 'abc-resume-1', command: 'solve', killRecoverySnapshotImages: ['start-command-resume/old:1'] }, exitCode: 0, status: 'executed', env: {} });
  assert.equal(action.shouldRemove, false, 'unverified snapshot chain');
  assert.deepEqual(action.snapshotImages, ['start-command-resume/abc:1', 'start-command-resume/old:1']);
});

test('the container is removed before its snapshot images, and never while its docker start recovery runs in it', async () => {
  const action = buildDockerTaskContainerCompletionAction({ sessionName: 'abc', sessionInfo: { isolationBackend: 'docker', sessionId: 'abc-resume-1', command: 'solve', executionUuid: 'exec' }, exitCode: 0, status: 'executed', dockerState: 'exited', preservation: { name: 'abc-resume-1', id: 'a'.repeat(64), uuid: 'exec', exitCode: 0, current: async () => true }, env: {} });
  const calls = [];
  const removeDockerContainer = async name => (calls.push(`rm ${name}`), { success: true });
  const removeImages = async (images, options) => {
    assert.equal(options.executionUuid, 'exec');
    calls.push(`rmi ${images.join(' ')}`);
  };
  await applyDockerTaskContainerCompletionAction(action, { removeDockerContainer, removeImages });
  assert.deepEqual(calls, ['rm ' + 'a'.repeat(64), 'rmi start-command-resume/abc:1']);
  calls.length = 0;
  await applyDockerTaskContainerCompletionAction(action, { removeDockerContainer, removeImages, sessionInfo: { killRecoveryContainerName: 'abc-resume-1' } });
  assert.deepEqual(calls, []);
});

test('retain snapshot images on missing exit evidence even if start-command already removed the container', async () => {
  const sessionInfo = { isolationBackend: 'docker', sessionId: 'abc-resume-1', command: 'solve' };
  const action = buildDockerTaskContainerCompletionAction({ sessionName: 'abc', sessionInfo, exitCode: null, status: 'executed', env: {}, containerRemoved: true });
  assert.equal(action.extraSection, '', 'a removed container is not advertised as kept');
  const calls = [];
  const removeDockerContainer = async name => (calls.push(`rm ${name}`), { success: true });
  const removeImages = async images => calls.push(`rmi ${images.join(' ')}`);
  await applyDockerTaskContainerCompletionAction(action, { removeDockerContainer, removeImages });
  assert.deepEqual(calls, [], 'snapshot may be the only remaining copy');
  calls.length = 0;
  const kept = buildDockerTaskContainerCompletionAction({ sessionName: 'abc', sessionInfo, exitCode: null, status: 'executed', env: { HIVE_MIND_KEEP_TASK_CONTAINER: 'always' }, containerRemoved: true });
  await applyDockerTaskContainerCompletionAction(kept, { removeDockerContainer, removeImages });
  assert.deepEqual([calls, kept.extraSection], [[], '']);
});

test('a snapshot resume records its image on the recovery session', async () => {
  const runner = { ...fakeRunner(), generateSessionId: () => 'fresh', executeWithIsolation: async () => assert.fail('no fresh launch') };
  const tracked = [];
  await recoverKilledSession({ sessionName: 'c1', sessionInfo: { ...info('c1', 1), killRecoverySnapshotImages: ['start-command-resume/c0:1'] }, runner, killed: true, env: { HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' }, snapshotGuard: { queue: createSnapshotQueue() }, readLastSessionId: () => 'thread', trackSession: (name, data) => tracked.push({ name, data }) });
  assert.deepEqual(tracked[0].data.killRecoverySnapshotImages, ['start-command-resume/c0:1', 'start-command-resume/c1:1']);
});

test('the prune script removes only tagged caches and node_modules/.cache, never sources', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-2889-'));
  const write = (rel, text = 'x') => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  write('ws/src/main.rs', 'fn main() {}');
  write('ws/Cargo.toml');
  write('ws/target/CACHEDIR.TAG', `${CACHEDIR_TAG_SIGNATURE}\n`);
  write('ws/target/debug/big', 'y'.repeat(8192));
  write('ws/untagged/target/keep');
  write('ws/fake/CACHEDIR.TAG', 'not a cache\n');
  write('ws/project/CACHEDIR.TAG', `${CACHEDIR_TAG_SIGNATURE}\n`);
  write('ws/project/package.json');
  write('ws/web/node_modules/.cache/babel/x');
  write('ws/web/node_modules/left-pad/index.js');
  execFileSync('git', ['init', '-q', path.join(root, 'ws')]);
  write('ws/.gitignore', '/target/\n/web/node_modules/\n');
  write('ws/.git/target/CACHEDIR.TAG', `${CACHEDIR_TAG_SIGNATURE}\n`);
  const script = buildSnapshotCachePruneScript({ roots: [root], requireGate: false });
  const out = execFileSync('sh', ['-c', script], { encoding: 'utf8' });
  const parsed = parseSnapshotCachePruneOutput(out);
  const exists = rel => fs.existsSync(path.join(root, rel));
  assert.equal(exists('ws/target'), false);
  assert.equal(exists('ws/web/node_modules/.cache'), false);
  for (const kept of ['ws/src/main.rs', 'ws/Cargo.toml', 'ws/untagged/target/keep', 'ws/fake/CACHEDIR.TAG', 'ws/project/package.json', 'ws/web/node_modules/left-pad/index.js', 'ws/.git/target/CACHEDIR.TAG']) assert.ok(exists(kept), kept);
  assert.equal(parsed.paths.length, 2);
  assert.ok(parsed.freedBytes > 0);
  assert.equal(parsed.gateOpen, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('partial gate text or a gate in task arguments never authorizes pruning', () => {
  assert.equal(describeDockerTaskLaunch(['sh', '-c', buildDockerStartGatedCommand('solve', 'c1', { failClosed: true })]).startGate, 'fail-closed');
  for (const argv of [
    ['sh', '-c', buildDockerStartGatedCommand('solve', 'c1', { failClosed: true, token: 'once' })],
    ['sh', '-c', FAIL_CLOSED_GATE.split(';')[0]],
    ['sh', '-c', TIMED_GATE + ' || exit 124'],
    ['echo', FAIL_CLOSED_GATE],
    ['sh', '-c', 'exec solve', FAIL_CLOSED_GATE],
  ])
    assert.notEqual(describeDockerTaskLaunch(argv).startGate, 'fail-closed');
});

function pruneFixture({ source = {}, gateMissing = true, killLost = false, restarted = false } = {}) {
  const calls = [];
  let status = 'exited',
    start = '2026-12-30T01:00:01Z';
  const run = async (cmd, args, options) => {
    if (args[1] === 'inspect') {
      const data = { id: originalId, name: '/c1', uuid: 'exec', status, start, end: status === 'exited' ? (calls.length ? '2026-12-30T01:01:05Z' : '2026-12-30T01:01:01Z') : '', entry: null, command: ['sh', '-c', FAIL_CLOSED_GATE], auto: false, policy: 'no', mounts: [], ...source };
      if (restarted && status === 'running' && calls.includes('exec')) data.start = '2026-12-30T01:01:04Z';
      return { stdout: JSON.stringify(Object.values(data)) };
    }
    if (args[0] === 'cp') {
      if (!gateMissing) return { stdout: 'gate' };
      throw Object.assign(new Error('absent'), { code: 1, stderr: 'Error response from daemon: Could not find the file /tmp/hive-mind-disk-baseline-c1 in container ' + originalId });
    }
    calls.push(args[0]);
    if (args[1] !== originalId || !options?.timeout) calls.push('unbound');
    if (args[0] === 'start') {
      status = 'running';
      start = '2026-12-30T01:01:03Z';
    }
    if (args[0] === 'exec') throw Object.assign(new Error('exit 3'), { stdout: 'gate-open\n' });
    if (args[0] === 'kill' && !killLost) status = 'exited';
    return { stdout: originalId + '\n' };
  };
  return { calls, options: { run, launch: describeDockerTaskLaunch(['sh', '-c', FAIL_CLOSED_GATE]), originalId, executionUuid: 'exec' } };
}

test('pruning cannot start another execution, a released gate or an auto-removed container', async () => {
  for (const scenario of [{ source: { uuid: 'other' } }, { source: { status: 'running' } }, { source: { id: 'f'.repeat(64) } }, { source: { auto: true } }, { source: { policy: 'always' } }, { source: { mounts: [{ Destination: '/tmp' }] } }, { gateMissing: false }]) {
    const { calls, options } = pruneFixture(scenario);
    await pruneStoppedContainerCaches('c1', options);
    assert.deepEqual(calls, []);
  }
});

test('unconfirmed stops after pruning block both snapshot and fresh fallback', async () => {
  for (const scenario of [{ killLost: true }, { restarted: true }, { thrown: true }]) {
    const { calls, options } = pruneFixture(scenario);
    const runner = fakeRunner({ launch: options.launch });
    runner.pruneStoppedContainerCaches = async () => {
      if (scenario.thrown) throw new Error('socket reset');
      return pruneStoppedContainerCaches('c1', options);
    };
    const result = await resumeKilledSessionInPlace({ sessionName: 'c1', sessionInfo: info('c1'), plan, runner, snapshotGuard: { queue: createSnapshotQueue() } });
    assert.equal(result.reason, 'container-unverified');
    assert.ok(!runner.calls.includes('resume c1-uuid'));
    if (scenario.restarted) assert.ok(!calls.includes('kill'));
  }
});

test('pruning holds the container in its closed gate, then kills it, even when the prune fails', async () => {
  const { calls, options } = pruneFixture();
  const result = await pruneStoppedContainerCaches('c1', options);
  assert.deepEqual(calls, ['start', 'exec', 'kill']);
  assert.equal(result.pruned, false);
  assert.match(result.reason, /gate/);
  // The gate check reads PID 1, and the script's own text must not satisfy it.
  const script = buildSnapshotCachePruneScript({ roots: [os.tmpdir()] });
  assert.match(script, /\/proc\/1\/cmdline/);
  assert.doesNotMatch(script, /hive-mind-disk-baseline-/);
  const refused = (() => {
    try {
      return execFileSync('sh', ['-c', script], { encoding: 'utf8' });
    } catch (error) {
      return error.status === 3 ? error.stdout : '';
    }
  })();
  assert.equal(parseSnapshotCachePruneOutput(refused).gateOpen, true);
});

test('cache discovery treats newline-containing paths as indivisible names', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'changes'));
  fs.writeFileSync(path.join(root, 'changes', 'untracked'), 'local edits');
  const cache = path.join(root, 'changes\nignored', 'node_modules', '.cache');
  fs.mkdirSync(cache, { recursive: true });
  const script = buildSnapshotCachePruneScript({ roots: [root], requireGate: false });
  execFileSync('sh', ['-c', script], { cwd: root });
  assert.ok(fs.existsSync(path.join(root, 'changes', 'untracked')));
});

test('prune checks the contents of stderr and rejects incomplete Docker receipts', async () => {
  for (const [step, receipt, expected] of [
    ['start', { stderr: Buffer.alloc(0) }, ['start', 'exec', 'kill']],
    ['start', { stderr: Buffer.from('warning') }, ['start']],
    ['start', { signal: 'SIGKILL' }, ['start']],
    ['start', { code: null }, ['start']],
    ['inspect', { code: 1 }, []],
    ['inspect', { killed: true }, []],
  ]) {
    const { calls, options } = pruneFixture();
    const run = async (file, args, opts) => {
      const result = await options.run(file, args, opts);
      return (args[0] === 'container' ? args[1] : args[0]) === step ? { ...result, ...receipt } : result;
    };
    await pruneStoppedContainerCaches('c1', { ...options, run });
    assert.deepEqual(calls, expected);
  }
});
