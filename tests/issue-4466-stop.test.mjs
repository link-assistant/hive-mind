/** @hive-mind-test-suite default,pr-essential */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coordinatedDockerStop } from '../src/lib/docker/isolation/stop-intent.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { stopDockerExecution } from '../src/lib/docker/isolation/stop.mjs';
import { createSessionPauseControls } from '../src/lib/sessions/pause.mjs';
import { matchesStopLink } from '../src/lib/sessions/task-target.mjs';
import { planKillRecovery } from '../src/lib/sessions/kill/resume.mjs';

const id = 'a'.repeat(64),
  uuid = '12345678-0000-4000-8000-100000000000';
function fixture({ state = 'running', force = false, signalFailure = false, replyLost = false, stageMs = 500 } = {}) {
  const calls = [];
  const intent = { executionUuid: uuid, container: 'task', stopAttempts: 0, force };
  const control = { state, uuid, id, started: 'first' };
  const options = {
    current: () => true,
    stageMs,
    save: async () => calls.push('save'),
    retain: async target => {
      assert.equal(target, id);
      calls.push('retain');
    },
    docker: async args => {
      calls.push(args.slice(0, 2).join(' '));
      if (args[0] === 'inspect') return { stdout: JSON.stringify([control.id, '/task', control.uuid, control.started, control.state, 137, false]) };
      assert.equal(args.at(-1), id);
      if (args[0] === 'kill') {
        if (!signalFailure) control.state = 'exited';
        if (replyLost || signalFailure) throw new Error('SIGTERM during transport');
      }
      return { stdout: '' };
    },
  };
  return { calls, control, options, intent, run: () => stopDockerExecution(intent, options) };
}
test('Docker controls bypass clink even for paused fix and solve, persist retention before dispatch and verify exit 137 without OOM', async () => {
  for (const command of ['fix', 'solve']) {
    const f = fixture({ state: 'paused' });
    const task = { sessionId: 'task', command, executionUuid: uuid, isolationBackend: 'docker' };
    const activeSessions = new Map([['task', task]]);
    const runner = { stopDockerExecution: (intent, opts) => stopDockerExecution(intent, { ...f.options, ...opts }), stopIsolatedSession: assert.fail };
    const controls = createSessionPauseControls({ activeSessions, sessionsInFlight: new Set(), getRunner: async () => runner, findSession: () => ({ sessionName: 'task', sessionInfo: task }), persist: async () => f.calls.push(task.stopPending ? 'pending' : 'saved') });
    const result = await controls.stopTrackedDockerSession('task');
    assert.equal(result.exited, true);
    assert.equal(result.oom, false);
    assert.equal(task.stopRequestedByUser, true);
    assert.deepEqual(f.calls, ['pending', 'inspect --type', 'retain', 'pending', 'inspect --type', 'unpause ' + id, 'kill --signal=TERM', 'pending', 'wait ' + id, 'inspect --type', 'saved']);
    await controls.stopTrackedDockerSession('task');
    assert.equal(f.calls.filter(call => call.startsWith('kill')).length, 1);
  }
});
test('held launch reports one confirmed dispatch and exit, with no rollback replay or credit for natural exit', async () => {
  for (const state of ['running', 'exited']) {
    const f = fixture({ state });
    const task = { sessionId: 'task', executionUuid: uuid, isolationBackend: 'docker', launchPending: true };
    const events = [];
    const runner = { stopDockerExecution: (intent, opts) => stopDockerExecution(intent, { ...f.options, ...opts }) };
    const controls = createSessionPauseControls({ activeSessions: new Map([['task', task]]), sessionsInFlight: new Set(), getRunner: async () => runner, findSession: () => ({ sessionName: 'task', sessionInfo: task }), persist: async () => {}, logEvent: (type, data) => events.push({ type, ...data }) });
    await controls.stopTrackedDockerSession('task', { force: true, deliver: true });
    if (state === 'running') await controls.stopTrackedDockerSession('task', { force: true, deliver: true });
    const expected = state === 'running' ? [uuid] : [];
    assert.deepEqual(
      events.filter(event => event.type === 'session_stop_dispatched' && event.containerId === id && event.signal === 'KILL').map(event => event.executionUuid),
      expected
    );
    assert.deepEqual(
      events.filter(event => event.type === 'session_stop_observed' && event.delivered && event.exited).map(event => event.executionUuid),
      expected
    );
    assert.equal(f.calls.filter(call => call.startsWith('kill')).length, expected.length);
  }
});

test('lost reply observes exit without claiming delivery, natural completion never triggers a signal', async () => {
  for (const state of ['running', 'exited']) {
    const f = fixture({ state, replyLost: true });
    const result = await f.run();
    assert.equal(result.delivered, false);
    assert.equal(result.exited, true);
    assert.match(result.warning, /unconfirmed/);
    assert.equal(f.calls.includes('kill --signal=TERM'), state === 'running');
  }
});
test('slow, failed and stale writes cannot authorize dispatch', { timeout: 2000 }, async () => {
  for (const save of [
    () => {
      throw new Error('stale lock');
    },
    () => new Promise(resolve => setTimeout(resolve, 50)),
  ]) {
    const f = fixture({ stageMs: 10 });
    f.options.save = save;
    const result = await f.run();
    assert.equal(result.pending, true);
    assert.match(result.warning, /persistence/);
    assert.equal(
      f.calls.some(s => s.startsWith('kill')),
      false
    );
  }
});
test('restart revalidates immutable ID, label and incarnation. Missing daemon never becomes a stop receipt', async () => {
  for (const change of [{ id: 'b'.repeat(64) }, { uuid: 'new' }, { started: 'next' }, null]) {
    const f = fixture({ signalFailure: true });
    const first = await f.run();
    assert.equal(first.pending, true);
    if (change) Object.assign(f.control, change);
    else
      f.options.docker = async () => {
        throw new Error('daemon unavailable');
      };
    const result = await stopDockerExecution(globalThis.structuredClone(f.intent), f.options);
    assert.equal(result.pending, true);
    assert.equal(result.state, 'unknown');
    assert.equal(f.calls.filter(call => call.startsWith('kill')).length, 1);
    const plan = await planKillRecovery({ sessionInfo: { command: 'solve', stopPending: f.intent, args: ['--on-session-kill', 'resume'] }, killed: true });
    assert.equal(plan.shouldResume, false);
  }
});
test('force is explicit and duplicate interrupted attempts are bounded', async () => {
  for (const force of [true, false]) {
    const f = fixture({ force, signalFailure: true });
    for (let i = 0; i < 4; i++) assert.equal((await f.run()).pending, true);
    assert.deepEqual(
      f.calls.filter(call => call.startsWith('kill')),
      Array(2).fill('kill --signal=' + (force ? 'KILL' : 'TERM'))
    );
  }
});
test('a PR mentioning an issue cannot be stopped using the issue URL', () => {
  const repo = 'https://github.com/o/r';
  const task = { url: repo + '/pull/10', urlContext: { resolvedIssueUrl: repo + '/issues/9' }, resolvedIssueUrl: repo + '/issues/9' };
  assert.equal(matchesStopLink(repo + '/issues/9', task), false);
  assert.equal(matchesStopLink(repo + '/pull/10#issuecomment-9', task), true);
  assert.equal(matchesStopLink(repo, task), false);
});

test('concurrent Docker controllers share one dispatch receipt and reject a replacement after restart', { skip: process.platform !== 'linux' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'stop-replay-'));
  const old = process.env.HIVE_MIND_STATE_DIR;
  process.env.HIVE_MIND_STATE_DIR = dir;
  t.after(async () => {
    if (old === undefined) delete process.env.HIVE_MIND_STATE_DIR;
    else process.env.HIVE_MIND_STATE_DIR = old;
    await rm(dir, { recursive: true, force: true });
  });
  const f = fixture();
  const go = () => coordinatedDockerStop({ ...f.intent }, f.options);
  const results = await Promise.all([go(), go()]);
  assert.ok(
    results.every(result => result.delivered && result.exited),
    JSON.stringify(results)
  );
  assert.equal(f.calls.filter(s => s.startsWith('kill')).length, 1);
  f.control.state = 'running';
  f.control.id = 'b'.repeat(64);
  const stale = await go();
  assert.equal(stale.state, 'unknown');
  assert.equal(f.calls.filter(s => s.startsWith('kill')).length, 1);

  // docker start can retain both the execution UUID and the container ID.
  f.control.id = id;
  f.control.started = 'resumed';
  const second = await coordinatedDockerStop({ ...f.intent, resumeCount: 1 }, f.options);
  assert.ok(second.exited && second.delivered, JSON.stringify(second));
  assert.equal(f.calls.filter(s => s.startsWith('kill')).length, 2);
  const delayed = await coordinatedDockerStop({ ...f.intent, force: true }, f.options);
  assert.equal(delayed.state, 'unknown');
  assert.ok(!delayed.delivered);
  assert.equal(f.calls.filter(s => s.startsWith('kill')).length, 2);
});
