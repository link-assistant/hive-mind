import { restoreTelegramCooldowns, installTelegramRateLimitTracker } from '../rate-limit.mjs';
import { timingSafeEqual } from 'node:crypto';
import { trustedArchive } from './archive.mjs';
import { deliveryContext, deliveryOutcome } from '../delivery.mjs';
import { matchesEvent, matchesMessage } from './receipt-proof.mjs';
import { parseTelegramCommandPrefix } from '../messages/telegram-command-text.mjs';
import { sqliteCode } from '../../runtime/sqlite-code.mjs';
import { openBackgroundIntake } from './intake-background.mjs';
const retryDelay = attempt => Math.round(Math.min(300000, 3000 * 2 ** Math.min(7, attempt)) * (1 + Math.random() / 4));
const messageOf = update => update.message || update.edited_message;
// Telegraf 4 does not forward the connection on ctx.reply. Restore it
// before recording the intent so retries use exactly the same destination.
function replyRoute(message, method, payload) {
  if (!message?.business_connection_id || payload?.chat_id !== message.chat.id || payload.business_connection_id != null) return payload;
  if (!method.startsWith('send') && !method.startsWith('editMessage')) return payload;
  return { ...payload, business_connection_id: message.business_connection_id };
}

export const installIntake = (bot, options) => installIntakeWithStore(bot, options, openBackgroundIntake);

async function sendWithReceipt(receipt, api, method, payload, args, durable = true) {
  const stage = deliveryContext.getStore()?.stage;
  // Placeholders must never be queued or complete a command receipt.
  if (stage === 'progress') return api(method, payload, ...args);
  if (durable) await receipt.sendLater(method, payload, null);
  try {
    const result = await api(method, payload, ...args);
    if (!matchesMessage(result, await receipt.expectedCard(payload), method === 'editMessageText', method, receipt.bot)) throw new Error('Missing Telegram receipt');
    await receipt.reply(payload, method === 'sendMessage' && result?.message_id, { method, message: result?.message_id ?? payload.message_id });
    return result;
  } catch (error) {
    const after = error?.response?.parameters?.retry_after;
    const outcome = deliveryOutcome(error);
    if (outcome === 'unchanged') await receipt.reply(payload);
    // The cancellation handler owns verification and the single fallback.
    // Do not leave a second edit in the outbox after it changes routes.
    else if (durable && deliveryContext.getStore()?.terminal && method === 'editMessageText') await receipt.failedReply(payload);
    // A failed result edit that never left the client is replaced by
    // updateProgress, so the outbox must not also deliver it later.
    else if (durable && ((method === 'editMessageText' && ['uncertain', 'cancelled'].includes(outcome)) || ['throttled', 'deferred'].includes(outcome) || (outcome === 'unsent' && !(stage === 'result' && method === 'editMessageText')))) await receipt.retryReply(payload, after * 1000 || retryDelay(0));
    else if (durable) await receipt.failedReply(payload, ['uncertain', 'cancelled'].includes(outcome) ? 'uncertain' : 'failed');
    throw error;
  }
}

export async function installIntakeWithStore(bot, { dir, startedAt, allowed, logReceipt, onPoll, now, readHistory, readReceipt, webhookSecret, replyPolicy, retentionDays, adapter, buffered = false }, openIntake) {
  readHistory ??= trustedArchive(process.env, now);
  const store = await openIntake(dir, { startedAt, now, retentionDays, buffered, readReceipt: readReceipt ?? readHistory?.receipt });
  const report = ids => {
    for (const id of ids) {
      try {
        logReceipt?.(bot.botInfo.id, id);
      } catch {
        console.warn('[intake] Receipt diagnostics unavailable');
      }
    }
  };
  const capture = (updates, accepted) => {
    const result = accepted ?? store.capture(bot.botInfo.id, updates, bot.botInfo.username);
    return Array.isArray(result) ? report(result) : result.then(report);
  };
  bot.telegram.reconcileReceipts = tasks => store.reconcile(bot.botInfo.id, tasks);
  const local = bot.telegram.callApi.bind(bot.telegram);
  const binding = adapter && openIntake === openBackgroundIntake ? { ...adapter, bot: installTelegramRateLimitTracker({ callApi: adapter.bot.bind(adapter) }, { maxRetries: 0 }).callApi } : (adapter ?? { kind: 'telegraf', protocol: 'bot', bot: local });
  let bound;
  const bind = id => {
    if (openIntake !== openBackgroundIntake) return (bound ??= store.transport(id, binding));
    return (bound ??= restoreTelegramCooldowns(store, id)
      .then(() => store.transport(id, binding))
      .catch(error => {
        bound = undefined;
        throw error;
      }));
  };
  if (bot.botInfo) await bind(bot.botInfo.id);
  else if (adapter) throw new Error('Initialize custom bot identity before installing intake');
  const call = async (method, ...args) => (bot.botInfo ? await bind(bot.botInfo.id) : local)(method, ...args);
  bot.telegram.closeIntake = () => store.close();
  bot.telegram.deliverySummary = () => store.results.summary(bot.botInfo.id);
  bot.telegram.deliverCompletion = (session, info, text, signal) => store.results.completion(bot.botInfo.id, call, session, info, text, signal);
  bot.telegram.restoreReceipt = (queue, task) => {
    const receipt = store.restore(bot.botInfo.id, queue, task);
    return receipt?.then ? receipt.then(value => withTelegram(value, task)) : withTelegram(receipt, task);
  };
  const withTelegram = (receipt, task) => {
    if (!receipt || (task?.messageId == null && !task?.replyToMessageId)) return receipt;
    // Restored tasks have no Telegraf update context. Keep their card edit
    // retries isolated from the shared bot client and from every other task.
    const telegram = Object.create(bot.telegram);
    telegram.callApi = (method, payload, ...args) => {
      const matches = method === 'editMessageText' ? task.messageId && payload?.message_id === task.messageId : method === 'sendMessage' && task.replyToMessageId && payload?.reply_to_message_id === task.replyToMessageId;
      if (!matches || !matchesEvent(receipt.route, method, payload)) return store.events.send(bot.botInfo.id, null, call, method, payload, ...args);
      return sendWithReceipt(receipt, call, method, payload, args);
    };
    return { ...receipt, telegram };
  };
  let recover;
  let nextScan = 0;
  bot.telegram.callApi = async (method, ...args) => {
    if (method !== 'getUpdates') return store.events.send(bot.botInfo?.id, null, call, method, ...args);
    return store
      .poll(
        bot.botInfo.id,
        call,
        args,
        (batch, accepted) => {
          try {
            return capture(batch, accepted);
          } catch (error) {
            console.error('[intake] Poll receipt persistence failed. Offset withheld.', sqliteCode(error) || error.code || error.name);
            throw error;
          }
        },
        async reconnected => {
          if (args[0]?.limit !== 1) onPoll?.();
          if (reconnected) nextScan = 0;
          const woken = await store.events.wake(bot.botInfo.id);
          if ((await store.results.wake(bot.botInfo.id)) || woken || reconnected) recover?.();
        },
        bot.botInfo.username
      )
      .catch(error => {
        onPoll?.(null);
        throw error;
      });
  };
  // Telegraf ends the HTTP response even on middleware errors.
  const handle = bot.handleUpdate.bind(bot);
  bot.handleUpdate = async (update, response) => {
    if (response) {
      const provided = response.req?.headers?.['x-telegram-bot-api-secret-token'];
      if (!webhookSecret || typeof provided !== 'string' || Buffer.byteLength(provided) !== Buffer.byteLength(webhookSecret) || !timingSafeEqual(Buffer.from(provided), Buffer.from(webhookSecret))) {
        response.statusCode = 403;
        response.end();
        return;
      }
      try {
        await capture([update]);
      } catch (error) {
        console.error('[intake] Webhook receipt persistence failed. Delivery rejected.', sqliteCode(error) || error.code || error.name);
        response.statusCode = 503;
        response.end();
        return;
      }
    }
    return handle(update, response);
  };
  bot.use(async (ctx, next) => {
    const m = messageOf(ctx.update);
    const botId = ctx.botInfo.id;
    await bind(botId);
    // Inline webhook replies cannot return evidence of acceptance.
    ctx.telegram.webhookReply = false;
    ctx.requestAcknowledgement = (text, options) => store.acknowledgements.request(ctx, text, options);
    if (ctx.update.edited_message || !parseTelegramCommandPrefix(m?.text) || m.from?.is_bot || !m.from) {
      await capture([ctx.update]);
      const native = adapter ? call : ctx.telegram.callApi.bind(ctx.telegram);
      ctx.telegram.callApi = (method, payload, ...args) => store.events.send(botId, ctx.update.update_id, native, method, replyRoute(m, method, payload), ...args);
      const acknowledgement = ctx.callbackQuery?.message && ctx.callbackQuery.data?.startsWith('hm:');
      return store.events.handle(botId, ctx.update, ctx, acknowledgement ? () => store.acknowledgements.receive(ctx) : next, replyPolicy);
    }
    let receipt = await store.begin(botId, ctx.update);
    if (receipt === null) {
      await capture([ctx.update]);
      receipt = await store.begin(botId, ctx.update);
    }
    if (!receipt) return;
    if (receipt.replay && !allowed(ctx)) {
      await receipt.reject('policy');
      return;
    }
    const api = adapter ? call : ctx.telegram.callApi.bind(ctx.telegram);
    ctx.operationId = 'telegram-' + botId + '-' + ctx.update.update_id;
    ctx.noReply = receipt.noReply;
    let notice = await receipt.notice();
    const route = { chat_id: m.chat.id, ...(m.business_connection_id && { business_connection_id: m.business_connection_id }) };
    ctx.intake = {
      ...receipt,
      backgroundRouting: Boolean(recover),
      createIssue: async (input, create) => {
        await receipt.createIssue(input, create);
        await store.results.deliver(botId, api, { id: ctx.update.update_id });
      },
      deliverResult: async (placeholder, text, signal) => {
        if (!(await receipt.saveResult(placeholder, text))) return false;
        return store.results.deliver(botId, api, { id: ctx.update.update_id, signal });
      },
      claim: () => {
        const result = receipt.claim();
        if (result?.then)
          return result.then(async claimed => {
            if (claimed) notice = await receipt.notice();
            return claimed;
          });
        if (result) notice = receipt.notice();
        return result;
      },
      acknowledgeDuplicate: async () => {
        const state = receipt.duplicate();
        if (!state || !allowed(ctx)) return;
        const text = state === 'ambiguous' ? 'Previous command outcome unknown. Check /queue before retrying.' : state === 'launching' && /https?:\/\//i.test(m.text) ? 'This URL is being processed. Check /queue for progress.' : 'This command is already being processed.';
        try {
          await ctx.telegram.callApi('sendMessage', { ...route, message_thread_id: m.message_thread_id, reply_to_message_id: m.message_id, text });
        } catch (error) {
          console.warn('[intake] Duplicate notice unavailable', error.response?.error_code || 'network');
        }
      },
      eligible: () => allowed(ctx),
      defer: async (after, silent = false) => {
        if (!allowed(ctx)) return receipt.reject('policy');
        if (parseTelegramCommandPrefix(m.text)?.command === 'auth') {
          // This command may contain credentials. Its body is never journaled.
          if (!(await receipt.reject('authentication input withheld')).changes) return;
          return sendWithReceipt(receipt, api, 'sendMessage', { ...route, message_thread_id: m.message_thread_id, reply_to_message_id: m.message_id, text: 'Authentication command not dispatched. Membership could not be verified. Authentication input was not saved.' }, []).catch(error => console.warn('[intake] Authentication disposition pending', error.response?.error_code || 'network'));
        }
        if (silent) return receipt.defer(after);
        const pending = !notice ? { ...route, message_thread_id: m.message_thread_id, reply_to_message_id: m.message_id, text: 'Command pending. Retrying bot membership checks.' } : null;
        const changed = await receipt.defer(after, pending);
        if (changed && pending) recover?.();
        return changed;
      },
      reject: async reason => {
        if (!(await receipt.reject(reason)).changes || !allowed(ctx) || (reason !== 'peer present' && !(notice && reason === 'external peer'))) return;
        if (!notice) {
          return sendWithReceipt(receipt, api, 'sendMessage', { ...route, message_thread_id: m.message_thread_id, reply_to_message_id: m.message_id, text: 'Command not dispatched. Multiple bots are present and ownership could not be verified.' }, []).catch(error => console.warn('[intake] Routing notice unavailable', error.response?.error_code || 'network'));
        }
        const payload = { ...route, message_id: notice, text: 'Command not dispatched by this bot. Multiple bots are present.' };
        try {
          await sendWithReceipt(receipt, api, 'editMessageText', payload, []);
        } catch (error) {
          console.warn('[intake] Resolution edit unavailable', error.response?.error_code || 'network');
        }
      },
    };
    ctx.telegram.callApi = async (method, payload, ...args) => {
      payload = replyRoute(m, method, payload);
      if (payload?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('hm:')) return store.events.send(botId, ctx.update.update_id, api, method, payload, ...args);
      if (!['sendMessage', 'editMessageText'].includes(method) || payload?.chat_id !== m.chat.id) return store.events.send(botId, ctx.update.update_id, api, method, payload, ...args);
      const original = { kind: 'message', chat: m.chat.id, topic: m.message_thread_id ?? 0, msg: m.message_id, business: m.business_connection_id ?? null, notice: await receipt.notice() };
      if (!matchesEvent(original, method, payload)) return store.events.send(botId, ctx.update.update_id, api, method, payload, ...args);
      if (notice && method === 'sendMessage' && (payload.message_thread_id || 0) === (m.message_thread_id || 0)) {
        payload = { ...payload, message_id: notice };
        delete payload.message_thread_id;
        delete payload.reply_to_message_id;
        delete payload.reply_parameters;
        method = 'editMessageText';
        notice = null;
      }
      // The replaceable notice slot is for a single status card. Ordinary
      // replies share the ordered event outbox with attachments and buttons.
      const sensitive = parseTelegramCommandPrefix(m.text)?.command === 'auth';
      if (!sensitive && !deliveryContext.getStore()?.stage) return store.events.send(botId, ctx.update.update_id, api, method, payload, ...args);
      return sendWithReceipt(receipt, api, method, payload, args, !sensitive);
    };
    return next();
  });
  return signal => {
    let running = false;
    let wakePending = false;
    let previousPoll;

    const tick = async () => {
      if (running || signal.aborted || !bot.botInfo) return;
      running = true;
      try {
        await bind(bot.botInfo.id);
        if (buffered) {
          const at = await store.lastPoll(bot.botInfo.id);
          if (at !== previousPoll) {
            previousPoll = at;
            onPoll?.(at);
            if (at != null) {
              await store.events.wake(bot.botInfo.id);
              await store.results.wake(bot.botInfo.id);
            }
          }
        }
        for (const update of [...(await store.events.due(bot.botInfo.id)), ...(await store.due(bot.botInfo.id))]) {
          if (signal.aborted) break;
          // eslint-disable-next-line no-await-in-loop -- preserve command order within each replay batch
          await bot.handleUpdate(update).catch(() => console.warn('[intake] Handler interrupted. Check pending receipts.'));
        }
        await store.deliver(bot.botInfo.id, call, signal);
        await store.events.recover(bot.botInfo.id, call, signal);
        await store.acknowledgements.remind(bot.botInfo.id, bot.telegram.callApi.bind(bot.telegram), signal);
        if (Date.now() >= nextScan) {
          nextScan = Date.now() + 30000;
          if (readHistory) await store.history(bot.botInfo.id, bot.botInfo.username, readHistory, allowed, signal).catch(error => console.warn('[intake] History unavailable', error.name));
          await store.scan(bot.botInfo.id).catch(error => console.warn('[intake] Receipt log unavailable', error.code || error.name));
          const health = await store.health();
          if (health.polls.some(row => row.ageMs > 120000)) console.warn('[intake] No successful Telegram poll for over two minutes');
          if (health.events?.inbound.some(row => ['pending', 'processing', 'missing'].includes(row.state) && Date.now() - row.oldest > 300000)) console.warn('[intake] Aging event receipts', health.events.pending);
          if (health.oldestMs > 300000 || health.gaps.length || health.uncertain) console.warn('[intake] Aging or unaccounted updates', health.pending, health.gaps.length, health.uncertain);
        }
      } catch (error) {
        console.error('[intake] Reconciliation failed', sqliteCode(error) || error.code || error.name);
      } finally {
        running = false;
        if (wakePending) {
          wakePending = false;
          void tick();
        }
      }
    };
    // A healthy poll can land after deliver() took its snapshot but
    // before the scan finishes. Coalesce signals without losing the wake.
    recover = () => {
      if (running) wakePending = true;
      else void tick();
    };
    void tick();
    const timer = setInterval(tick, 5000);
    if (!buffered) timer.unref();
    signal.addEventListener(
      'abort',
      () => {
        clearInterval(timer);
        if (bot.botInfo) Promise.resolve(store.poll.release(bot.botInfo.id)).catch(error => console.warn('[intake] Cannot release poll', error.name));
      },
      { once: true }
    );
  };
}
