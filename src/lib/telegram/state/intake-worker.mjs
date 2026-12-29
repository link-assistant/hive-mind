import { parentPort, workerData } from 'node:worker_threads';
import { openIntake } from './intake.mjs';
import { trustedArchive } from './archive.mjs';
import { post, answer, decode, settle } from './intake-wire.mjs';
import { deliveryContext } from '../delivery.mjs';

const archive = trustedArchive(process.env, Date.now);
const store = await openIntake(workerData.dir, { ...workerData.options, readReceipt: archive?.receipt });
function descriptor(receipt) {
  return receipt && Object.fromEntries(Object.entries(receipt).filter(([, value]) => typeof value !== 'function'));
}
async function execute(operation, args) {
  switch (operation) {
    case 'transport': {
      const [bot, kind, protocol] = args;
      store.transport(bot, { kind, protocol, bot: () => {} });
      return;
    }
    case 'begin':
      return descriptor(store.begin(...args));
    case 'restore':
      return descriptor(store.restore(...args));
    case 'receipt': {
      const [identity, method, ...fields] = args;
      const receipt = store.resumeReceipt(identity);
      if (!Object.hasOwn(receipt, method) || typeof receipt[method] !== 'function') throw new Error('Unknown receipt operation');
      if (method === 'batchTarget') return descriptor(receipt.batchTarget(...fields));
      if (method === 'claim') return { claimed: receipt.claim(), duplicate: receipt.duplicate() };
      return receipt[method](...fields);
    }
    case 'poll': {
      const [bot, call, options, username] = args;
      let accepted, reconnected;
      // Capture and offset advance must share a synchronous SQLite transaction.
      const batch = await store.poll(
        bot,
        call,
        options,
        updates => {
          accepted = store.capture(bot, updates, username);
        },
        connected => {
          reconnected = connected;
        }
      );
      return { batch, accepted, reconnected };
    }
    case 'release':
      return store.poll.release(...args);
    case 'handle': {
      const [bot, update, next, policy] = args;
      const ctx = {};
      return store.events.handle(
        bot,
        update,
        ctx,
        async () => {
          if (await next()) ctx.noReply();
        },
        () => policy
      );
    }
    case 'history':
      return archive && store.history(args[0], args[1], archive, args[2], args[3]);
    default: {
      const [group, method] = operation.split('.');
      const target = method ? store[group] : store;
      const key = method || group;
      if (!Object.hasOwn(target, key) || typeof target[key] !== 'function') throw new Error('Unknown intake operation');
      return target[key](...args);
    }
  }
}
parentPort.on('message', port => {
  const pending = new Map();
  let sequence = 0;
  const invoke = (index, args) =>
    new Promise((resolve, reject) => {
      const callback = ++sequence;
      pending.set(callback, { resolve, reject });
      post(port, { callback, index, args });
    });
  port.on('message', wire => {
    const packet = decode(wire, invoke);
    if (packet.callback) {
      const reply = pending.get(packet.callback);
      pending.delete(packet.callback);
      if (reply) settle(packet, reply.resolve, reply.reject);
      return;
    }
    void deliveryContext.run(wire.context, () => answer(port, () => execute(packet.operation, packet.args))).finally(() => port.close());
  });
  port.on('close', () => {
    for (const waiter of pending.values()) waiter.reject(new Error('Intake request cancelled'));
    pending.clear();
  });
});
parentPort.postMessage('ready');
