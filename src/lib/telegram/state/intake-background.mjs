import { MessageChannel, Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { deliveryContext } from '../delivery.mjs';
import { parseTelegramCommandPrefix } from '../messages/telegram-command-text.mjs';
import { answer, decode, post, settle } from './intake-wire.mjs';

const receiptMethods = ['elect', 'notice', 'defer', 'routingProbes', 'membership', 'reserveDirect', 'reserve', 'identify', 'retryReply', 'reply', 'expectedCard', 'failedReply', 'sendLater', 'launch', 'progressCard', 'beginLookup', 'lookupProgress', 'waitLookup', 'saveResult', 'noReply', 'createIssue', 'reject'];
const attempt = result => result && { sessionId: result.sessionId, executionUuid: result.executionUuid, preparation: result.preparation };
export async function openBackgroundIntake(dir, { startedAt, retentionDays, buffered = false } = {}) {
  const worker = new Worker(new URL('./intake-worker.mjs', import.meta.url), { workerData: { dir, options: { startedAt, retentionDays, buffered } }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 96 } });
  let stopped;
  const pending = new Set();
  const stop = error => {
    stopped = error;
    for (const reject of pending) reject(error);
  };
  worker.on('error', stop);
  worker.on('exit', code => stop(new Error('Receipt worker stopped (' + code + ')')));
  try {
    const [ready] = await once(worker, 'message', { signal: AbortSignal.timeout(30000) });
    if (ready !== 'ready') throw new Error('Receipt worker failed to initialize');
  } catch (error) {
    await worker.terminate();
    throw error;
  }
  worker.unref();
  async function run(operation, ...args) {
    if (stopped) throw stopped;
    if (pending.size >= 256) throw new Error('Receipt worker at capacity');
    const { port1, port2 } = new MessageChannel();
    let cancel, timer;
    try {
      return await new Promise((resolve, reject) => {
        cancel = reject;
        timer = setTimeout(() => reject(Object.assign(new Error('Receipt worker timed out'), { code: 'ETIMEDOUT' })), operation === 'poll' ? 75000 : 180000);
        timer.unref();
        pending.add(reject);
        const callbacks = [];
        worker.postMessage(port2, [port2]);
        port1.on('close', () => reject(new Error('Receipt channel closed')));
        port1.on('message', wire => {
          try {
            const packet = decode(wire);
            if (!packet.callback) return settle(packet, resolve, reject);
            void deliveryContext.run(wire.context, () => answer(port1, () => callbacks[packet.index](...packet.args), packet.callback)).catch(reject);
          } catch (error) {
            reject(error);
          }
        });
        post(port1, { operation, args }, callbacks);
      });
    } finally {
      clearTimeout(timer);
      pending.delete(cancel);
      port1.close();
    }
  }
  const methods = (group, names) => Object.fromEntries(names.map(name => [name, (...args) => run(group + name, ...args)]));
  function proxy(receipt, message) {
    if (!receipt) return receipt;
    const { bot, receiptId, attempt: lease } = receipt;
    const identity = { bot, receiptId, attempt: lease, command: parseTelegramCommandPrefix(message?.text)?.command, business: message?.business_connection_id };
    const request = (method, ...args) => run('receipt', identity, method, ...args);
    for (const method of receiptMethods) receipt[method] = (...args) => request(method, ...args);
    if (lease !== undefined) receipt.batchTarget = async url => proxy(await request('batchTarget', url));
    let duplicate;
    receipt.claim = async () => {
      const result = await request('claim');
      duplicate = result.duplicate;
      return result.claimed;
    };
    receipt.duplicate = () => duplicate;
    receipt.backoff = ({ launchHistory, waitingReason, nextAttemptAt }, result) => request('backoff', { launchHistory, waitingReason, nextAttemptAt }, attempt(result));
    // Synchronous queue APIs submit in order. A reserve must still see a
    // committed queue record before any launcher is invoked.
    const record = (...args) => request(...args).catch(error => console.error('[intake] Receipt update failed', error.code || error.name));
    let queued;
    receipt.queue = id => {
      queued = request('queue', id);
      queued.catch(error => console.error('[intake] Cannot record queue', error.code || error.name));
      return queued;
    };
    receipt.reserve = async (id, reservation) => {
      await queued;
      return request('reserve', id, reservation);
    };
    receipt.finish = async (state, result) => {
      await queued?.catch(() => {});
      if (state === 'cancelled')
        return request('finish', state, attempt(result)).catch(error => {
          console.error('[intake] Cancellation receipt failed', error.code || error.name);
          return false;
        });
      return record('finish', state, attempt(result));
    };
    return receipt;
  }
  const context = ctx => ({ from: ctx.from, botInfo: ctx.botInfo, chat: ctx.chat, message: ctx.message, callbackQuery: ctx.callbackQuery, reply: (...args) => ctx.reply(...args), answerCbQuery: (...args) => ctx.answerCbQuery(...args) });
  const poll = async (bot, call, options, capture, onPoll, username) => {
    // Telegraf also ships a non-native AbortSignal. Forward cancellation
    // through a fresh native signal without transferring the caller's signal.
    const parent = options[1]?.signal;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (parent?.aborted) cancel();
    else parent?.addEventListener('abort', cancel, { once: true });
    try {
      const { batch, accepted, reconnected } = await run('poll', bot, call, [options[0], { ...options[1], signal: controller.signal }], username);
      capture?.(batch, accepted);
      await onPoll?.(reconnected);
      return batch;
    } finally {
      parent?.removeEventListener('abort', cancel);
    }
  };
  poll.release = bot => run('release', bot);
  return {
    ...methods('', ['cooldowns', 'capture', 'due', 'deliver', 'reconcile', 'lastPoll', 'health', 'scan']),
    results: methods('results.', ['summary', 'completion', 'deliver', 'wake']),
    events: {
      ...methods('events.', ['send', 'due', 'recover', 'wake']),
      async handle(bot, update, ctx, next, policy) {
        let result;
        await run(
          'handle',
          bot,
          update,
          async () => {
            let declined = false;
            ctx.operationId = 'telegram-' + bot + '-' + update.update_id;
            ctx.noReply = () => {
              declined = true;
            };
            result = await next();
            return declined;
          },
          policy?.(ctx)
        );
        return result;
      },
    },
    acknowledgements: {
      ...methods('acknowledgements.', ['remind']),
      request: (ctx, ...args) => run('acknowledgements.request', context(ctx), ...args),
      receive: ctx => run('acknowledgements.receive', context(ctx)),
    },
    history: (bot, username, read, allowed, signal) => run('history', bot, username, allowed, signal),
    async begin(bot, update) {
      return proxy(await run('begin', bot, update), update.message);
    },
    async restore(...args) {
      return proxy(await run('restore', ...args));
    },
    async transport(id, adapter) {
      await run('transport', id, adapter.kind, adapter.protocol);
      return adapter.bot.bind(adapter);
    },
    poll,
    async close() {
      try {
        await run('close');
      } finally {
        await worker.terminate();
      }
    },
  };
}

export async function readIntakeHealth(dir, options) {
  const worker = new Worker(new URL('./intake-health.mjs', import.meta.url), { workerData: { dir, options }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 64 } });
  try {
    const [health] = await once(worker, 'message', { signal: AbortSignal.timeout(30000) });
    return health;
  } finally {
    await worker.terminate();
  }
}
