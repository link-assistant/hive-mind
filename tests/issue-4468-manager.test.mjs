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
