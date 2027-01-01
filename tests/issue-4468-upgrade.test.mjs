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
