// Reproduce a bot-only shutdown without contacting Telegram or launching a solve.
import process from 'node:process';
import { setTimeout, clearTimeout } from 'node:timers';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeRouting } from '../src/orchestrator/lib/options.mjs';
import { mergeArgsWithOverrides } from '../src/lib/cli/args-overrides.mjs';
import { injectLanguageIfMissing } from '../src/lib/telegram/messages/telegram-command-args.mjs';
import { applySolveToolAlias, getSolveToolAliasFromText, parseCommandArgs } from '../src/lib/telegram/solve/command.mjs';
import assert from 'node:assert/strict';
import { createShutdownHandler } from '../src/lib/telegram/state/lifecycle.mjs';
import { openIntake } from '../src/lib/telegram/state/intake.mjs';
import { snapshotTasks } from '../src/lib/telegram/state/instance-state.mjs';
import { stateToStringTree, stringTreeToState } from '../src/lib/telegram/state/state-store.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';
import { createIsolationAwareQueueCallback, extractIsolationFromArgs } from '../src/lib/telegram/isolation.mjs';
import { withEditReceipt } from '../tests/helpers/telegram-receipt.mjs';

const url = 'https://github.com/link-assistant/agent/issues/361';
export const args = [url, '--think', 'high', '--auto-merge', '--tool', 'codex', '--attach-logs', '--verbose', '--no-tool-check', '--disable-report-issue', '--language', 'en'];
export const session = '84afaefe-3b5f-4017-9632-952e51fc4094';
export const id = 'solve-1798744076669-blp58gw';

export function mockTelegram(store, edits) {
  return {
    editMessageText: withEditReceipt(async (chat, msg, _, text) => {
      edits.push({ chat, msg, text });
      return { message_thread_id: 4, reply_to_message: { message_id: 11 } };
    }),
    restoreReceipt: (key, task) => store.restore(1, key, task),
    reconcileReceipts: tasks => store.reconcile(1, tasks),
  };
}
export async function interrupt(store, phase, signalProcess = false) {
  const message = { chat: { id: 10 }, message_thread_id: 4, message_id: 11, from: { id: 12 }, text: '/codex ' + url + ' —think high —auto-merge', date: Math.floor(Date.now() / 1000) };
  const update = { update_id: 20, message };
  store.capture(1, [update]);
  const intake = store.begin(1, update);
  assert.ok(intake.claim());
  const controller = new globalThis.AbortController();
  const edits = [];
  const telegram = mockTelegram(store, edits);
  let launches = 0;
  const gate = Promise.withResolvers();
  const runner = {
    supportsDispatchFence: true,
    generateSessionId: () => session,
    async executeWithIsolation(command, original, { signal, onDispatch }) {
      assert.deepEqual(original, args);
      if (phase === 'dispatched' && onDispatch()) launches++;
      gate.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      if (phase !== 'dispatched') assert.equal(onDispatch(), false);
      throw signal.reason;
    },
  };
  const queue = new SolveQueue({
    autoStart: false,
    executeCallback: createIsolationAwareQueueCallback(
      'docker',
      runner,
      () => {},
      null,
      false,
      null,
      () => {},
      { signal: controller.signal }
    ),
  });
  const tool = getSolveToolAliasFromText(message.text);
  const entered = applySolveToolAlias(normalizeRouting(parseCommandArgs(message.text)), tool);
  const locked = '--attach-logs --verbose --no-tool-check --disable-report-issue --isolation docker'.split(' ');
  const { backend, filteredArgs } = extractIsolationFromArgs(mergeArgsWithOverrides(entered, locked));
  const item = queue.enqueue({ id, url, args: injectLanguageIfMissing(filteredArgs, 'en'), tool, commandAlias: tool, perCommandIsolation: backend, ctx: { message, chat: message.chat, from: message.from, telegram, intake } });
  item.messageInfo = { chatId: 10, messageId: 15, messageThreadId: 4 };
  queue.queues.codex.shift();
  item.setStarting();
  queue.processing.set(id, item);
  let work;
  if (phase !== 'selection') {
    work = queue.executeItem(item);
    await gate.promise;
  }
  if (phase === 'cancel') intake.finish('cancelled');
  let tasks;
  const shutdown = createShutdownHandler({
    logger: { event: () => {} },
    cleanup: () => {
      queue.stop({ shutdown: true });
      controller.abort();
      tasks = stringTreeToState(stateToStringTree(snapshotTasks({ queue })));
    },
  });
  if (signalProcess) {
    const received = Promise.withResolvers();
    const guard = setTimeout(() => received.reject(new Error('SIGTERM was not observed')), 3000);
    process.once('SIGTERM', signal => shutdown(signal).then(received.resolve, received.reject));
    process.kill(process.pid, 'SIGTERM');
    await received.promise.finally(() => clearTimeout(guard));
  } else await shutdown('SIGTERM');
  await work;
  return { tasks, edits, launches, failures: queue.failed.length };
}
if (import.meta.main) {
  const dir = process.argv[2];
  const store = await openIntake(dir);
  try {
    const result = await interrupt(store, 'preparation', true);
    await writeFile(join(dir, 'snapshot.json'), JSON.stringify(result), { flag: 'wx', mode: 0o600 });
  } finally {
    store.close();
  }
}
