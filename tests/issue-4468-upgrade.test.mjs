/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { managerExecution, managerResume, resumeGeneration } from '../src/recovery/manager-resume.mjs';

const stamp = ms => new Date(ms).toISOString();
async function legacy(t) {
  const dir = await mkdtemp(join(tmpdir(), 'upgrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const key of ['HIVE_MIND_STATE_DIR', 'START_APP_FOLDER']) {
    const prev = process.env[key];
    process.env[key] = dir;
    t.after(() => {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    });
  }
  const execution = randomUUID(),
    name = randomUUID(),
    containerId = 'a'.repeat(64);
  // 2.63.3 persisted this subset even when the caller supplied observedContainerId.
  const info = { sessionId: name, executionUuid: execution, dockerContainerName: name, startTime: stamp(1000), command: 'solve', args: ['--working-directory', '/work'], pauseWorkingDirectory: '/work', tool: 'codex', chatId: 23, messageThreadId: 77, messageId: 42, isolationBackend: 'docker', retainedForResume: true, completionExitCode: 137 };
  const observed = { execution, containerId, name, session: name, started: stamp(3000), finished: stamp(5000), exitCode: 137, state: 'exited' };
  const launcher = { uuid: execution, alias: 'old-alias', command: 'solve --working-directory /work', options: { isolated: 'docker', isolationMode: 'detached', sessionName: name, containerId }, status: 'executed', startTime: stamp(2000), endTime: stamp(6000), exitCode: 137, attempt: { number: 1, startedAt: stamp(2000) } };
  const save = async (fields = {}, records = [launcher]) => {
    await writeFile(join(dir, 'sessions.json'), JSON.stringify({ version: 1, sessions: { [name]: { ...info, ...fields } } }));
    await writeFile(join(dir, 'executions.lino'), JSON.stringify(records));
  };
  await save();
  const manager = { execution, manager: true };
  const opts = { probe: async () => observed, now: () => 7000 };
  return { dir, manager, info, opts, launcher, save, observed };
}

test('a cold 2.63.3 upgrade binds missing identity once across bot and manager, preserving original card', async t => {
  const { dir, manager, info, opts, observed } = await legacy(t);
  const original = await readFile(join(dir, 'sessions.json'), 'utf8');
  assert.equal(await managerExecution('old-alias'), manager.execution);
  let calls = 0;
  const launch = () => {
    calls++;
    return { success: true };
  };
  const preview = await resumeGeneration({ ...manager, preview: true }, launch, opts);
  assert.equal(preview.containerId, observed.containerId);
  assert.equal(calls, 0);
  assert.ok(!(await readdir(dir)).includes('manager-resume'));
  const attempts = await Promise.allSettled([resumeGeneration(manager, launch, opts), resumeGeneration({ execution: manager.execution, name: info.sessionId }, launch, opts)]);
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
  assert.equal(calls, 1);
  await assert.rejects(resumeGeneration(manager, launch, opts), /already/);
  assert.equal(await readFile(join(dir, 'sessions.json'), 'utf8'), original);
  assert.equal((await readdir(join(dir, 'manager-resume', 'bindings'))).length, 1);
});
test('manager receipt for bound generation accepts only a new running start of that exact container', async t => {
  const { manager, info, opts, observed } = await legacy(t);
  await resumeGeneration(manager, () => ({ success: true }), opts);
  const probe = async () => ({ state: 'running', started: stamp(8000) });
  assert.equal((await managerResume(info, { probe })).containerId, observed.containerId);
  assert.equal(await managerResume({ ...info, startTime: stamp(2000) }, { probe }), null);
});
test('legacy identity verification refuses ambiguous, missing and stale ownership or conflicting workspace', async t => {
  const { manager, opts, save, launcher, observed } = await legacy(t);
  let sent = 0;
  const resume = (probe = opts.probe) => resumeGeneration(manager, () => sent++, { ...opts, probe });
  for (const change of [{ session: undefined }, { started: stamp(7000) }, { exitCode: 1 }, { name: 'replacement' }, { containerId: 'b'.repeat(64) }]) await assert.rejects(resume(async () => ({ ...observed, ...change })));
  for (const records of [[], [launcher, launcher], [{ ...launcher, paused: true }], [{ ...launcher, options: { ...launcher.options, stopRequestedAt: stamp(5000) } }], [{ ...launcher, attemptHistory: [{ number: 1 }] }]]) {
    await save({}, records);
    await assert.rejects(resume());
  }
  for (const fields of [{ pausedBy: 'manual' }, { startTime: stamp(9000) }, { pauseWorkingDirectory: '/other' }, { stopPending: true }]) {
    await save(fields);
    await assert.rejects(resume());
  }
  await save();
  let probes = 0;
  await assert.rejects(
    resume(async () => {
      if (++probes === 2) await save({}, []);
      return observed;
    })
  );
  assert.equal(probes, 2);
  assert.equal(sent, 0);
});

test('manager and policy share one unpause allocation, honor independent holds and check generation ownership', async t => {
  const { guardedUnpause, setHold } = await import('../src/pressure/verification.mjs');
  const { readState, saveState, withCapacity } = await import('../src/pressure/state.mjs');
  const { policy } = await import('../src/pressure/policy.mjs');
  const { save, observed } = await legacy(t);
  const { execution, containerId, started, name } = observed;
  const pause = pausedBy => save({ retainedForResume: false, paused: true, pausedBy, observedContainerId: containerId });
  await pause('capacity');
  const at = Date.now();
  const state = { at, host: 'server', reports: [{ at, kind: 'disk', free: 5e10, peak: 0, rate: 0 }], config: policy(), ready: true, stable: true, thaw: { execution }, recovery: {} };
  const owner = { execution, containerId, name, host: state.host, started, action: 'pause', outcome: 'confirmed' };
  let sends = 0;
  const send = async () => {
    sends++;
    return { success: true };
  };
  const readDocker = async () => JSON.stringify([containerId, '/' + name, execution, started, sends ? 'running' : 'paused']);
  const manual = () => guardedUnpause(execution, send, { readDocker });
  await saveState('current', state);
  await setHold(true, execution);
  await setHold(true);
  await setHold(false);
  assert.deepEqual((await readState('operator')).executions, [execution]);
  await assert.rejects(manual(), /hold/);
  await setHold(false, execution);
  await assert.rejects(manual(), /ownership/);
  await saveState('owners', [owner]);
  await saveState('current', { ...state, thaw: { execution: randomUUID() } });
  await assert.rejects(manual(), /selected unpause/);
  await saveState('current', state);
  assert.equal(sends, 0);
  const results = await Promise.allSettled([manual(), withCapacity({ execution, recovery: true, unpause: true }, send)]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(sends, 1);
  await pause('operator');
  sends = 0;
  await rm(join(process.env.HIVE_MIND_STATE_DIR, 'pressure', 'allocation.json'));
  await saveState('current', { ...state, thaw: null });
  await assert.rejects(withCapacity({ execution, recovery: true, unpause: true }, send), /selected unpause/);
  assert.equal((await manual()).success, true);
  assert.equal(sends, 1);
});

test('the manager CLI previews old aliases without writing and uses the retained-container guard on apply', { timeout: 10000 }, async t => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { dir, observed } = await legacy(t);
  const { execution, containerId, name, started, finished, exitCode } = observed;
  const script = (file, body) => writeFile(join(dir, file), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o700 });
  await script(
    'docker',
    `case "$1" in
  ps) echo '${containerId} ${name}' ;;
  inspect) echo '${JSON.stringify([containerId, '/' + name, execution, started, 'exited', finished, exitCode, name])}' ;;
  *) exit 20 ;;
esac`
  );
  await script(
    '$',
    `test "$1" = --resume
test "$2" = '${execution}'
test "$HIVE_MIND_RESUME_SOURCE" = '${name}'
test "$HIVE_MIND_RESUME_UUID" = '${execution}'
test -x "$START_DOCKER_BIN"
echo dispatch`
  );
  const run = (...args) => promisify(execFile)(process.execPath, ['src/pressure/command.mjs', 'resume', 'old-alias', ...args], { env: { ...process.env, PATH: dir + ':' + process.env.PATH } });
  const preview = JSON.parse((await run('--dry-run')).stdout);
  assert.equal(preview.legacy, true);
  assert.equal(preview.containerId, containerId);
  assert.ok(!(await readdir(dir)).includes('manager-resume'));
  await assert.rejects(run('--', 'solve', '--working-directory', '/replacement'), /legacy Docker identity/);
  assert.equal((await run('--', 'solve', '--working-directory', '/work')).stdout, 'dispatch\n');
  await assert.rejects(run('--dry-run'), /already requested/);
});

test('a missing persisted resume intent is rejected before dispatch and a lost acknowledgement blocks replay', async t => {
  const { resumeKilledSessionInPlace } = await import('../src/lib/sessions/kill/resume.in-place.mjs');
  const { info, opts, save, observed } = await legacy(t);
  const explicitResumePending = { resumeCount: 0, logStartBytes: 0 };
  const sessionInfo = { ...info, stopRequestedByUser: true, explicitResumePending };
  let calls = 0;
  const runner = {
    checkDockerContainerExists: async () => true,
    resumeGeneration: (target, launch) => resumeGeneration(target, launch, opts),
    resumeIsolatedSession: async () => {
      calls++;
      throw new Error('private launcher output');
    },
  };
  const resume = () => resumeKilledSessionInPlace({ sessionName: info.sessionId, sessionInfo, runner, requireRetained: true });
  const blocked = await resume();
  assert.equal(blocked.reason, 'resume-unconfirmed');
  assert.equal(calls, 0);
  assert.match(blocked.error, /before dispatch/);
  await save(sessionInfo);
  const lost = await resume();
  assert.equal(calls, 1);
  assert.match(lost.error, /may have started/);
  assert.doesNotMatch(lost.error, /private/);
  sessionInfo.observedContainerId = observed.containerId;
  assert.equal((await resume()).reason, 'resume-unconfirmed');
  assert.equal(calls, 1);
});
