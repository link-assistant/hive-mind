/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { deliveryContext } from '../src/lib/telegram/delivery.mjs';

test('every solve alias acknowledges before provider preflights and reuses the card for the queue', async () => {
  const source = await readFile(new URL('../src/cli/telegram-bot.mjs', import.meta.url), 'utf8');
  const launch = source.slice(source.indexOf('async function launchSolveTarget'), source.indexOf('const detachedSolveCommand'));
  const checking = launch.indexOf('await admission.checking()');
  assert.ok(checking > 0 && ['validateRuntimeModelInArgs(', 'autoAcceptInviteForRepo(', 'validateGitHubEntityExistence(', 'preflightRepositoryTarget(', 'planSolveLaunchWait(', 'canStartCommand('].every(call => launch.indexOf(call) > checking));
  assert.match(launch, /await admission.queued\(queueMessage\)/);
  assert.match(source, /await admission.checking\(\);\s+const .*await prepareBatchBlockers/);
});

test('slow access checks, rejection, delegation and two queued targets do not share a final receipt', async () => {
  const { admissionProgress } = await import('../src/lib/telegram/solve/admission.mjs');
  const chat = { id: 7 };
  const message = { message_id: 1, message_thread_id: 12 };
  const events = [];
  let counter = 1;
  const reply = async (_ctx, text, opts) => {
    events.push([deliveryContext.getStore()?.stage, ++counter, text]);
    assert.equal(opts.reply_to_message_id, 1);
    return { text, message_id: counter, chat, message_thread_id: 12, reply_to_message: message };
  };
  const edit = async (_api, chatId, id, _, text) => {
    events.push([deliveryContext.getStore()?.stage, id, text]);
    assert.equal(chatId, 7);
    return { message_id: id, chat, message_thread_id: 12 };
  };
  const progress = admissionProgress({ message, chat }, 'en', { reply, edit });
  await progress.checking();
  assert.match(events[0][2], /Checking/);
  await progress.checking();
  assert.equal((await progress.queued('queued one')).message_id, 2);
  await progress.checking();
  assert.equal((await progress.queued('queued two')).message_id, 3);
  await progress.checking();
  await progress.finish('no open issues');
  assert.deepEqual(
    events.map(([stage, id]) => [stage, id]),
    [
      ['progress', 2],
      ['progress', 2],
      ['progress', 3],
      ['progress', 3],
      ['progress', 4],
      ['result', 4],
    ]
  );
});
