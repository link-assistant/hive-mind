/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { getActiveTopSessions, registerTopCommand } from '../src/lib/telegram/commands/telegram-top-command.mjs';
import { formatTerminalWatchMessage, reconcileWatchCompletion } from '../src/lib/telegram/commands/telegram-terminal-watch-command.mjs';

test('terminal watch cannot display success with a missing exit or a contradictory kill footer', () => {
  for (const exitCode of [null, 137]) {
    const statusResult = { status: 'executed', exitCode };
    assert.doesNotMatch(formatTerminalWatchMessage({ completed: true, statusResult }), /✅/);
  }
});
test('a failure footer corrects an already terminal status', () => {
  const footer = '\n' + '='.repeat(50) + '\nFinished: 2026-06-14 19:10:49.822\nExit Code: 137\n';
  const { statusResult } = reconcileWatchCompletion({ status: 'executed', exitCode: 0 }, footer, () => true);
  assert.equal(statusResult.status, 'killed');
  assert.equal(statusResult.exitCode, 137);
});
function harness(t, run) {
  let callback;
  registerTopCommand(
    {
      command() {},
      action: (_, handler) => {
        callback = handler;
      },
    },
    { runScreen: run }
  );
  const sessions = getActiveTopSessions();
  sessions.set(-19, { messageId: 12, screenName: 'top-chat--19', screenId: '342.top-chat--19' });
  t.after(() => sessions.delete(-19));
  return async (message = 12) => {
    const answers = [];
    await callback({ match: ['', '-19'], chat: { id: -19 }, from: { id: 3 }, callbackQuery: { message: { message_id: message } }, telegram: { getChatMember: async () => ({ status: 'creator', user: { id: 3 } }), editMessageText: async () => true }, answerCbQuery: async value => answers.push(value) });
    return answers;
  };
}
test('a stale stop button cannot stop a newer monitor', async t => {
  const calls = [];
  const stop = harness(t, async args => calls.push(args));
  await stop(11);
  assert.deepEqual(calls, []);
  assert.equal(getActiveTopSessions().has(-19), true);
});
test('unconfirmed screen exit retains a retryable stop target', async t => {
  const stop = harness(t, async args => {
    if (args[0] === '-ls') return { stdout: '  342.top-chat--19  (Detached)\n' };
    throw Error('signal');
  });
  assert.doesNotMatch((await stop()).join(), /successfully/);
  assert.equal(getActiveTopSessions().has(-19), true);
});

test('missing, blank and non-text screen listings cannot authorize a stop', async t => {
  for (const stdout of [undefined, '', '  ', { matchAll: () => [['', '342.top-chat--19', 'top-chat--19']] }]) {
    const calls = [];
    const stop = harness(t, async args => {
      calls.push(args);
      return { stdout };
    });
    assert.doesNotMatch((await stop()).join(), /successfully/);
    assert.deepEqual(calls, [['-ls']]);
    assert.equal(getActiveTopSessions().has(-19), true);
  }
});
