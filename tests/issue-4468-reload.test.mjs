/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { args, session, id, mockTelegram, interrupt } from '../experiments/issue-4468-reload.mjs';
import { recoverInterruptedStart } from '../src/lib/telegram/state/interrupted-start.mjs';
import { openIntake } from '../src/lib/telegram/state/intake.mjs';
import { restoreQueuedTasks } from '../src/lib/telegram/state/instance-state.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';
for (const phase of ['selection', 'preparation', 'operator', 'dispatched', 'cancel']) {
  test('bot SIGTERM during ' + phase + ' preserves the authorized /codex request without replaying a dispatch', { timeout: 5000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'reload-'));
    let store = await openIntake(dir);
    t.after(async () => {
      store.close();
      await rm(dir, { recursive: true, force: true });
    });

    let result;
    if (phase === 'preparation' && process.platform !== 'win32') {
      store.close();
      await promisify(execFile)(process.execPath, ['experiments/issue-4468-reload.mjs', dir], { signal: t.signal });
      result = JSON.parse(await readFile(join(dir, 'snapshot.json'), 'utf8'));
    } else {
      result = await interrupt(store, phase);
      store.close();
    }
    const { tasks, edits, failures } = result;
    let { launches } = result;
    store = await openIntake(dir);
    const telegram = mockTelegram(store, edits);
    const preview = { dir, snapshot: { exists: true, state: { tasks } }, session };
    if (phase === 'operator') {
      assert.equal((await recoverInterruptedStart(preview)).blocker, null);
      assert.equal((await recoverInterruptedStart({ ...preview, apply: true })).requeued, true);
      assert.equal((await recoverInterruptedStart({ ...preview, apply: true })).requeued, false);
    }
    if (phase === 'dispatched' || phase === 'cancel') assert.ok((await recoverInterruptedStart(preview)).blocker);
    if (phase === 'dispatched') {
      assert.match(edits[0].text, /Recovering.*Held for review/);
      assert.equal(failures, 0);
    }
    const next = new SolveQueue({
      autoStart: false,
      executeCallback: async task => {
        assert.deepEqual(task.args, args);
        assert.equal(task.tool, 'codex');
        assert.equal(task.perCommandIsolation, 'docker');
        launches++;
        return { success: true, sessionId: session, executionUuid: globalThis.crypto.randomUUID() };
      },
    });
    t.after(() => next.stop());
    const { restored } = await restoreQueuedTasks({ tasks, queue: next, telegram, strict: true });
    if (phase === 'cancel' || phase === 'dispatched') {
      assert.equal(restored.length, 0);
      assert.equal(launches, phase === 'cancel' ? 0 : 1);
      return;
    }
    assert.equal(failures, 0);
    assert.equal(restored.length, 1);
    assert.equal(restored[0].id, id);
    if (phase === 'preparation') assert.equal(restored[0].sessionName, session);
    assert.equal(edits[0].chat, 10);
    assert.equal(edits[0].msg, 15);
    assert.match(edits[0].text, /Recovering.*shutdown.*Requeued/);
    assert.equal(restored[0].lastRenderedText != null, true);
    await Promise.all([next.executeItem(restored[0]), next.executeItem(restored[0])]);
    assert.equal(launches, 1);
    assert.equal(store.health().recent[0].state, 'launched');
    assert.equal((await restoreQueuedTasks({ tasks, queue: new SolveQueue({ autoStart: false }), telegram })).restored.length, 0);
  });
}
