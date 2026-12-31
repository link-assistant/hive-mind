/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { addSubscriber, removeSubscriber, restoreSubscribers, notifySubscribers, onSubscribersChanged, registerSubscribeCommands, isSubscribed } from '../src/lib/telegram/subscribers.mjs';
import { SolveDependencyTracker } from '../src/lib/telegram/solve/dependencies.mjs';
import { solveQueueDependencyMethods } from '../src/lib/telegram/solve/queue.dependencies.mjs';
import { runSolveBatch } from '../src/lib/telegram/solve/batch.mjs';

test('concurrent dependency rechecks only release a waiting item once', async () => {
  const ids = [];
  const tracker = new SolveDependencyTracker({ onRelease: async ({ item }) => ids.push(item.id) });
  tracker.decide = () => ({ action: 'release' });
  for (const id of ['a', 'b']) tracker.add({ id }, { targets: [{ label: 'done' }] });
  await Promise.all([tracker.reconcile(), tracker.reconcile()]);
  assert.deepEqual(ids, ['a', 'b']);
});
test('synchronous and asynchronous recheck failures remain visible', async t => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  for (const reconcile of [
    () => {
      throw Error('private');
    },
    async () => {
      throw Error('private');
    },
  ]) {
    const result = await solveQueueDependencyMethods.reconcileDependencies.call({ dependencies: { size: 1, reconcile } });
    assert.equal(result.error, 'dependency-recheck-failed');
  }
  assert.equal(errors.length, 2);
  assert.doesNotMatch(JSON.stringify(errors), /private/);
});
test('subscriber notifications need a matching receipt and cannot replay ambiguous forwards', async t => {
  addSubscriber(100);
  t.after(() => removeSubscriber(100));
  assert.equal((await notifySubscribers()).failures.length, 1);
  const stale = await notifySubscribers({ bot: { telegram: { sendMessage: async () => ({ message_id: 8, chat: { id: 100 }, text: 'stale' }) } }, fallbackText: 'fresh' });
  assert.equal(stale.failures.length, 1);
  let sends = 0;
  const notify = forwardMessage =>
    notifySubscribers({
      bot: {
        telegram: {
          forwardMessage,
          sendMessage: async () => {
            sends++;
            return { message_id: 2, chat: { id: 200 } };
          },
        },
      },
      fromChatId: 2,
      messageId: 3,
      fallbackText: 'text',
    });
  for (const forward of [
    async () => ({ message_id: 4 }),
    async () => ({ message_id: 0, chat: { id: 100 } }),
    async () => {
      throw Error('private');
    },
  ]) {
    const result = await notify(forward);
    assert.equal(result.failures.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.equal(sends, 0);
  }
  const result = await notify(async () => {
    throw Object.assign(Error('private'), { response: { error_code: 400 } });
  });
  assert.equal(sends, 1);
  assert.equal(result.sent, 0);
  assert.equal(result.failures.length, 1);
});
test('subscriptions reject chat ids and respect async topic denial', async t => {
  const handlers = {};
  t.after(() => removeSubscriber(101));
  registerSubscribeCommands(
    {
      command: (name, fn) => {
        handlers[name] = fn;
      },
    },
    { isTopicAuthorized: async () => false }
  );
  await handlers.subscribe({ chat: { type: 'group' }, from: { id: 101 }, reply: async () => {} });
  assert.equal(isSubscribed(101), false);
  assert.equal(restoreSubscribers([{ userId: '-12' }, { userId: 0 }]), 0);
  assert.equal(addSubscriber(-12), false);
});
test('subscription persistence rejection is observed without leaking private details', async t => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  const unsubscribe = onSubscribersChanged(async () => {
    throw Error('private');
  });
  t.after(() => {
    unsubscribe();
    removeSubscriber(102);
  });
  addSubscriber(102);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors.length, 1);
  assert.doesNotMatch(JSON.stringify(errors), /private/);
});
test('batch rejects contradictory starts, hides credentials and continues', async () => {
  const logs = [];
  const result = await runSolveBatch({
    urls: ['a', 'b', 'c', 'd', 'e'],
    optionArgs: [],
    sleep: async () => {},
    reply: async () => {},
    log: line => logs.push(line),
    launch: async ([url], reject) => {
      if (url === 'a') return { started: 'false' };
      if (url === 'b') reject('rejected');
      if (url === 'c') throw Error('Authorization: Bearer ABCDEFGHIJKLMNOPQRSTUVWXYZ');
      if (url === 'd') return { started: true, signal: 'SIGTERM' };
      return { started: true };
    },
  });
  assert.deepEqual(result.started, ['e']);
  assert.doesNotMatch(JSON.stringify([logs, result]), /ABCDEFGHIJKLMNOP/);
});
