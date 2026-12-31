/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { managerResume, recordManagerResume } from '../src/recovery/manager-resume.mjs';
import { createSessionPauseControls } from '../src/lib/sessions/pause.mjs';
import { reportRecoveryLifecycle } from '../src/lib/sessions/recovery-lifecycle.mjs';
import { withEditReceipt } from './helpers/telegram-receipt.mjs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

for (const command of ['fix', 'solve'])
  test('manager recovery verifies ' + command + ' identity and retries the original status across restart', { timeout: 10000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'resume-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const logPath = join(dir, 'verbose');
    await writeFile(logPath, 'ordinary output\n'.repeat(4000));
    const execution = randomUUID(),
      containerId = 'b'.repeat(64),
      name = 'original';
    let record;
    await recordManagerResume(execution, {
      probe: async () => ({ execution, containerId, name, state: 'exited', started: new Date(1000).toISOString() }),
      now: () => 3000,
      save: async (_dir, _file, value) => {
        record = value;
      },
    });
    const info = { command, logPath, chatId: 10, messageId: 15, messageThreadId: 4, startTime: new Date(1000), executionUuid: execution, observedContainerId: containerId, sessionId: name, retainedForResume: true };
    const proof = { read: async () => record, probe: async () => ({ state: 'running', started: new Date(4000).toISOString() }) };
    for (const override of [{ stopRequestedByUser: true }, { stopPending: {} }, { paused: true }, { observedContainerId: 'c'.repeat(64) }, { startTime: new Date(5000) }]) assert.equal(await managerResume({ ...info, ...override }, proof), null);
    const receipt = await managerResume(info, proof);
    const activeSessions = new Map([[name, info]]);
    let saved;
    const controls = createSessionPauseControls({
      activeSessions,
      persist: async (_, value) => {
        saved = globalThis.structuredClone(value);
      },
    });
    const entry = { sessionName: name, sessionInfo: info };
    const status = { uuid: execution, sessionName: name, processIds: { containerId }, resumeCount: 0 };
    const runner = { querySessionStatus: async () => status };
    assert.equal(await controls.adoptManagerResume(entry, receipt, runner), null);
    status.resumeCount++;
    assert.ok((await controls.adoptManagerResume(entry, receipt, runner)).success);
    assert.deepEqual(saved, activeSessions.get(name));
    assert.equal(saved.retainedForResume, undefined);
    const edits = [];
    const bot = {
      telegram: {
        editMessageText: withEditReceipt(async (chat, msg, _, text) => {
          edits.push({ chat, msg, text });
          if (edits.length === 1) throw new Error('response lost');
          return { message_thread_id: 4 };
        }),
      },
    };
    async function report() {
      const sessionInfo = globalThis.structuredClone(saved);
      await reportRecoveryLifecycle({
        sessionInfo,
        sessionName: name,
        bot,
        persist: () => {
          saved = globalThis.structuredClone(sessionInfo);
        },
      });
    }
    await report();
    const { sessionToTask } = await import('../src/lib/telegram/state/instance-state.mjs');
    assert.equal(sessionToTask(name, saved).status, 'resuming');
    assert.equal(saved.recoveryLifecycle.pendingPhase, 'running');
    await report();
    assert.equal(saved.recoveryLifecycle.lastEdit.messageId, 15);
    await report();
    assert.equal(edits.length, 2);
    for (const edit of edits) {
      assert.equal(edit.chat, 10);
      assert.equal(edit.msg, 15);
      assert.match(edit.text, /Recovering\.\.\./);
      assert.doesNotMatch(edit.text, /completed successfully/);
    }
    const at = new Date().toISOString();
    await writeFile(logPath, '[HIVE-MIND WORKER] ' + JSON.stringify({ id: randomUUID(), at, activity: at }) + '\n', { flag: 'a' });
    await report();
    assert.equal(sessionToTask(name, saved).status, 'running');
    assert.match(edits.at(-1).text, /Executing/);
  });

test('simultaneous CLI and monitor claims, lost acknowledgement and a later verified generation', async t => {
  const { resumeGeneration } = await import('../src/recovery/manager-resume.mjs');
  const root = await mkdtemp(join(tmpdir(), 'claim-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const execution = randomUUID();
  const id = { execution, name: 'task', containerId: 'c'.repeat(64) };
  let current = { ...id, started: new Date(1000).toISOString(), state: 'exited' };
  const options = { root, probe: async () => current };
  let calls = 0;
  const send = () => {
    calls++;
    throw new Error('Lost acknowledgement');
  };
  const attempts = await Promise.allSettled([resumeGeneration(id, send, options), resumeGeneration({ execution, manager: true }, send, options)]);
  assert.equal(calls, 1);
  assert.ok(attempts.every(attempt => attempt.status === 'rejected'));
  await assert.rejects(resumeGeneration(id, send, options), /already/);
  current = { ...current, state: 'running' };
  await assert.rejects(resumeGeneration(id, send, options), /exited/);
  current = { ...current, started: new Date(5000).toISOString(), state: 'exited' };
  await assert.rejects(resumeGeneration({ ...id, containerId: 'd'.repeat(64) }, send, options), /identity/);
  assert.equal((await resumeGeneration(id, () => ({ success: true }), options)).success, true);
  await assert.rejects(resumeGeneration(id, send, options), /already/);
  assert.equal(calls, 1);
});

test('an explicit pause takes ownership from policy and manual unpause honors an administrator hold', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pause-owner-'));
  const previous = process.env.HIVE_MIND_STATE_DIR;
  process.env.HIVE_MIND_STATE_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.HIVE_MIND_STATE_DIR;
    else process.env.HIVE_MIND_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const { saveState } = await import('../src/pressure/state.mjs');
  await saveState('operator', { hold: true });
  const info = { isolationBackend: 'docker', executionUuid: randomUUID(), paused: true, pausedBy: 'capacity', pauseCount: 1 };
  let calls = 0,
    saved;
  const controls = createSessionPauseControls({
    findSession: sessionName => ({ sessionName, sessionInfo: info }),
    sessionsInFlight: new Set(),
    persist: async (_, record) => {
      saved = { ...record };
    },
    getRunner: async () => ({
      querySessionStatus: async () => ({ uuid: info.executionUuid }),
      inspectDockerContainerState: async () => 'paused',
      pauseDockerSession: async () => ({ success: true, status: 'already-paused' }),
      unpauseDockerSession: async () => {
        calls++;
        return { success: true, status: 'unpaused' };
      },
    }),
  });
  assert.equal((await controls.pauseTrackedSession('task', { requestedBy: 'operator', reason: 'maintenance' })).alreadyPaused, true);
  assert.equal(saved.pausedBy, 'operator');
  assert.equal(saved.pauseReason, 'maintenance');
  assert.equal(saved.pauseCount, 1);
  assert.match((await controls.unpauseTrackedSession('task')).error, /hold/);
  assert.equal(calls, 0);
  assert.equal(info.paused, true);
  await saveState('operator', { hold: false });
  assert.equal((await controls.unpauseTrackedSession('task')).success, true);
  assert.equal(calls, 1);
});

test('a manager thread resume keeps the draft check without a second start notice', async t => {
  const { startWorkSession } = await import('../src/lib/cli/solve/session.mjs');
  const original = process.env;
  const parent = randomUUID();
  process.env = { ...original, HIVE_MIND_PARENT_SESSION_ID: parent, START_SESSION_NAME: parent, START_EXECUTION_ID: randomUUID(), START_ATTEMPT: '2' };
  delete process.env.HIVE_MIND_KILL_RECOVERY;
  const { owner, repo } = global;
  Object.assign(global, { owner: 'o', repo: 'r' });
  t.after(() => Object.assign(global, { owner, repo }));
  t.after(() => {
    process.env = original;
  });
  let starts = 0,
    reads = 0;
  const $ = arg => {
    if (!Array.isArray(arg))
      return strings => {
        if (arg.stdin && arg.stdin !== 'ignore') {
          starts++;
          return { code: 0, stdout: JSON.stringify({ id: 1, body: JSON.parse(arg.stdin).body }) };
        }
        return $(strings);
      };
    reads++;
    return { code: 0, stdout: JSON.stringify({ isDraft: true, state: 'OPEN' }) };
  };
  const work = resume => startWorkSession({ isContinueMode: true, prNumber: 10, argv: { autoContinue: true, tool: 'codex', resume }, log: async () => {}, formatAligned: () => '', $ });
  await work(randomUUID());
  assert.equal(starts, 0);
  assert.ok(reads > 0);
  await work(null);
  assert.equal(starts, 1);
  process.env.START_ATTEMPT = '1';
  await work(randomUUID());
  assert.equal(starts, 2);
});

test('lost summary acknowledgements survive restart, preserving distinct /fix passes and targets', async t => {
  const { postTrackedComment, WORKING_SESSION_SUMMARY_AUTOMATION_MARKER } = await import('../src/lib/github/comments/tool-comments.mjs');
  const home = await mkdtemp(join(tmpdir(), 'comments-'));
  const original = process.env;
  const parent = randomUUID();
  process.env = { ...original, HOME: home, HIVE_MIND_PARENT_SESSION_ID: parent, START_SESSION_NAME: parent, START_EXECUTION_ID: randomUUID(), START_ATTEMPT: '1', HIVE_MIND_FIX_RECEIPT: randomUUID() + '/' + randomUUID() };
  t.after(async () => {
    process.env = original;
    await rm(home, { recursive: true, force: true });
  });
  const body = WORKING_SESSION_SUMMARY_AUTOMATION_MARKER + '\n## Working session summary\nsynthetic';
  let writes = 0,
    visible = false,
    remoteId = 13;
  const created = new Date().toISOString();
  const $ = opts => strings => {
    if (opts.stdin && opts.stdin !== 'ignore') {
      writes++;
      throw new Error('ECONNRESET');
    }
    if (strings.join('').includes('api user')) return { code: 0, stdout: 'me' };
    return { code: 0, stdout: JSON.stringify([visible ? [{ id: remoteId, body, user: { login: 'me' }, created_at: created }] : []]) };
  };
  const publish = (targetNumber = 1) => postTrackedComment({ $, owner: 'o', repo: 'r', targetNumber, body });
  assert.equal((await publish()).uncertain, true);
  process.env.START_ATTEMPT = '2';
  assert.equal((await publish()).uncertain, true);
  assert.equal(writes, 1);
  visible = true;
  assert.deepEqual(await publish(), { ok: true, commentId: '13' });
  remoteId = 14;
  assert.equal((await publish()).uncertain, true);
  assert.equal(writes, 1);
  visible = false;
  await Promise.all([publish(2), publish(2)]);
  process.env.HIVE_MIND_FIX_RECEIPT = randomUUID() + '/' + randomUUID();
  await publish();
  assert.equal(writes, 3);
});

test('manager restart checks the saved Docker generation and concurrent stop before dispatch', async t => {
  const { managerExecution, resumeGeneration } = await import('../src/recovery/manager-resume.mjs');
  const { requestLaunchStop } = await import('../src/lib/sessions/stop-request.mjs');
  const root = await mkdtemp(join(tmpdir(), 'restart-'));
  const previous = process.env.HIVE_MIND_STATE_DIR;
  process.env.HIVE_MIND_STATE_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.HIVE_MIND_STATE_DIR;
    else process.env.HIVE_MIND_STATE_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const execution = randomUUID();
  const identity = { execution, name: 'original', containerId: 'e'.repeat(64), started: new Date(5000).toISOString(), state: 'exited' };
  const session = { sessionId: 'original', executionUuid: execution, isolationBackend: 'docker', observedContainerId: identity.containerId, retainedForResume: true };
  const save = fields => writeFile(join(root, 'sessions.json'), JSON.stringify({ version: 1, sessions: { original: { ...session, ...fields } } }));
  let launches = 0;
  const restart = probe =>
    resumeGeneration(
      { execution, manager: true },
      () => {
        launches++;
        return { success: true };
      },
      { root, probe }
    );
  await save({});
  assert.equal(await managerExecution('original'), execution);
  assert.equal(await managerExecution(execution), execution);
  await assert.rejects(
    restart(async () => null),
    /identity/
  );
  await assert.rejects(
    restart(async () => ({ ...identity, containerId: 'f'.repeat(64) })),
    /identity/
  );
  for (const flags of [{ stopPending: {} }, { stopRequestedByUser: true }, { pausedBy: 'admin' }, { explicitResumePending: {} }]) {
    await save(flags);
    await assert.rejects(
      restart(async () => identity),
      /held/
    );
  }
  await save({});
  let probes = 0;
  await assert.rejects(
    restart(async () => {
      if (++probes === 2) await requestLaunchStop('original', true);
      return identity;
    }),
    /stop/
  );
  assert.equal(launches, 0);
  await rm(join(root, 'stop-original.json'));
  await save({ isolationBackend: 'tmux', observedContainerId: undefined });
  await restart(async () => null);
  assert.equal(launches, 1);
  await save({});
  await restart(async () => ({ ...identity, started: new Date(10000).toISOString() }));
  assert.equal(launches, 2);
});

test('automatic unpause edits the same card and waits for post-unpause activity, even after a bot restart', async t => {
  const { reconcileDockerPause } = await import('../src/lib/sessions/pause.mjs');
  const { sessionPhases } = await import('../src/lib/sessions/monitor/terminal-progress.mjs');
  const root = await mkdtemp(join(tmpdir(), 'capacity-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logPath = join(root, 'worker.log');
  const now = Date.now();
  const worker = { id: randomUUID(), at: new Date(now - 100).toISOString(), activity: new Date(now - 2000).toISOString() };
  let sessionInfo = { sessionId: 'original', messageId: 42, chatId: 1, command: 'fix', isolationBackend: 'docker', observedContainerId: 'a'.repeat(64), executionUuid: randomUUID(), paused: true, pausedBy: 'capacity', logPath };
  const edits = [];
  const bot = {
    telegram: {
      editMessageText: withEditReceipt(async (chat, id, _, text) => {
        edits.push({ chat, id, text });
        return {};
      }),
    },
  };
  const tick = async () => {
    await writeFile(logPath, 'verbose output\n'.repeat(4000) + '[HIVE-MIND WORKER] ' + JSON.stringify(worker) + '\n');
    await reportRecoveryLifecycle({ bot, sessionName: 'original', sessionInfo, options: { recoveryNow: () => now } });
    sessionInfo = JSON.parse(JSON.stringify(sessionInfo));
  };
  reconcileDockerPause(sessionInfo, 'running', {}, () => new Date(now - 1000));
  await tick();
  assert.equal(edits.length, 1);
  assert.match(edits[0].text, /Recovering\.\.\./);
  assert.equal(sessionPhases([sessionInfo]).verifiedResumed, 0);
  worker.at = worker.activity = new Date(now).toISOString();
  await tick();
  await tick();
  assert.equal(edits.length, 2);
  assert.ok(edits.every(edit => edit.chat === 1 && edit.id === 42));
  assert.match(edits[1].text, /Executing/);
  assert.doesNotMatch(edits[1].text, /Recovering\.\.\./);
  assert.equal(sessionPhases([sessionInfo]).verifiedResumed, 1);
  assert.equal(sessionInfo.recoveryLifecycle, undefined);
});

test('manager reads the launcher store asynchronously and fails closed for legacy or linked stores', async t => {
  const { readExecutionStore } = await import('../src/hive-manager/task/lib/read-execution-store.mjs');
  const { symlink } = await import('node:fs/promises');
  const appFolder = await mkdtemp(join(tmpdir(), 'manager-store-'));
  t.after(() => rm(appFolder, { recursive: true, force: true }));
  const read = () => readExecutionStore({ allowMissing: true, appFolder });
  assert.deepEqual(await read(), []);
  const legacy = join(appFolder, 'executions.links');
  const current = join(appFolder, 'executions.lino');
  const records = [{ uuid: randomUUID(), alias: 'retained' }];
  await writeFile(legacy, JSON.stringify(records));
  await assert.rejects(read, { code: 'ENOENT' });
  await symlink(legacy, current);
  await assert.rejects(read);
  await rm(current);
  await writeFile(current, JSON.stringify(records));
  assert.deepEqual(await read(), records);
});
