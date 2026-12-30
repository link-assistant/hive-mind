import { accountError } from './account-connectors.mjs';
import { matchesAccountRoute, matchesTdReceipt } from './account-routing.mjs';
import { accountFingerprint, accountIntake, differenceReader } from './account-intake.mjs';
// Accept initialized Anygram adapters. Never discover accounts, open another
// session or fall back to a different transport when verification fails.
import { randomBytes } from 'node:crypto';
import { createOperations } from '../../network/operations.mjs';

export const protocols = Object.freeze({
  bot: 'bot',
  grammy: 'bot',
  telegraf: 'bot',
  'node-telegram-bot-api': 'bot',
  mtproto: 'mtproto',
  gramjs: 'mtproto',
  teleproto: 'mtproto',
  mtcute: 'mtproto',
  tdl: 'tdlib',
});
function validate(adapter, protocol) {
  if (!adapter || !Object.hasOwn(protocols, adapter.kind) || protocols[adapter.kind] !== protocol || adapter.protocol !== protocol) throw new Error('Unsupported Telegram adapter');
}

export function botTransport(db) {
  db.exec('CREATE TABLE IF NOT EXISTS telegram_backends(bot INTEGER PRIMARY KEY,kind TEXT)');
  // Existing updates came through Telegraf. Changing the SDK of an in-flight
  // operation requires a deliberate migration, even on the same account.
  db.exec("INSERT OR IGNORE INTO telegram_backends SELECT DISTINCT bot,'telegraf' FROM checkpoints");
  const bind = db.prepare('INSERT OR IGNORE INTO telegram_backends VALUES(?,?)');
  const get = db.prepare('SELECT kind FROM telegram_backends WHERE bot=?');
  return (bot, adapter) => {
    validate(adapter, 'bot');
    if (typeof adapter.bot !== 'function' || !Number.isSafeInteger(bot)) throw new Error('An initialized bot is required');
    bind.run(bot, adapter.kind);
    if (get.get(bot).kind !== adapter.kind) throw new Error('Telegram transport changed during recovery');
    return adapter.bot.bind(adapter);
  };
}

// Account adapters are intentionally separate from Bot API updates. They
// have a different identity, cursor and schema. No inferred read receipts.
export function accountOutbox({ db, transaction, now, retentionDays }) {
  const retired = (row, params) => JSON.stringify({ fingerprint: accountFingerprint([row.service, String(row.owner), row.operation, row.part, params]) });
  const operations = createOperations({
    db,
    transaction,
    now,
    onChange: row => {
      if (row.status === 'confirmed') db.prepare('UPDATE network_operations SET intent=? WHERE service=? AND owner=? AND operation=? AND part=?').run(retired(row, JSON.parse(row.intent).params), row.service, row.owner, row.operation, row.part);
    },
  });
  return (account, adapter, readBack) => {
    if (!Number.isSafeInteger(account) || account <= 0) throw new Error('Missing account identity');
    const td = adapter?.protocol === 'tdlib';
    validate(adapter, td ? 'tdlib' : 'mtproto');
    const invoke = td ? adapter.client?.invoke?.bind(adapter.client) : adapter.invoke?.bind(adapter);
    if (!invoke) throw new Error('Account invocation unavailable');
    const service = 'account-' + adapter.kind;
    const key = (operation, part) => ({ service, owner: account, operation, part });
    const validRoute = (operation, params) => {
      const event = db.prepare('SELECT chat,topic,msg FROM account_events WHERE operation=? AND account=?').get(operation, account);
      return matchesAccountRoute(event, params, account, td);
    };
    const transport = {
      async apply({ operation, intent, signal }) {
        if (!validRoute(operation, intent.params)) throw new Error('Invalid account reply destination');
        try {
          if (td) return await invoke({ ...intent.params, _: 'sendMessage' });
          return await invoke({ method: 'messages.sendMessage', params: { ...intent.params, random_id: BigInt(intent.randomId) } }, { signal });
        } catch (error) {
          throw accountError(error);
        }
      },
      async verify(entry, result) {
        if (!validRoute(entry.operation, entry.intent.params)) return { status: 'blocked', code: 'destination' };
        if (result === undefined) {
          let evidence;
          try {
            evidence = await readBack?.({ ...entry, intent: globalThis.structuredClone(entry.intent) });
          } catch (error) {
            throw accountError(error);
          }
          if (evidence?.status === 'absent') return { status: 'absent' };
          if (evidence?.status === 'confirmed' && Number.isSafeInteger(evidence.messageId) && evidence.messageId > 0) return { status: 'confirmed', receipt: { messageId: evidence.messageId } };
          return { status: 'unknown' };
        }
        const { intent } = entry;
        // TDLib may return a local temporary ID before updateMessageSendSucceeded.
        if (td) {
          if (matchesTdReceipt(intent.params, result) && Number.isSafeInteger(result.id) && result.id > 0) return { status: 'confirmed', receipt: { messageId: result.id } };
          return { status: 'unknown' };
        }
        const tag = value => value?._ ?? value?.className;
        const mappings = result?.updates?.filter?.(item => ['updateMessageID', 'UpdateMessageID'].includes(tag(item)) && String(item.random_id ?? item.randomId) === intent.randomId);
        const id = mappings?.length ? mappings[0].id : ['updateShortSentMessage', 'UpdateShortSentMessage'].includes(tag(result)) ? result.id : null;
        if (!Number.isSafeInteger(id) || id <= 0 || mappings?.some(item => item.id !== id)) return { status: 'unknown' };
        // Some native replies only acknowledge the random ID. When Telegram
        // also returns the message, contradictory content invalidates the ID.
        for (const update of result.updates ?? []) {
          if (!['updateNewMessage', 'UpdateNewMessage', 'updateNewChannelMessage', 'UpdateNewChannelMessage'].includes(tag(update))) continue;
          if (update.message?.id === id && update.message.message !== intent.params.message) return { status: 'unknown' };
        }
        return { status: 'confirmed', receipt: { messageId: id } };
      },
    };
    function enqueue(operation, parts) {
      if (typeof operation !== 'string' || !operation || !Array.isArray(parts) || !parts.length) throw new Error('Invalid message operation');
      transaction(() => {
        const existing = db.prepare("SELECT service,count(*) n FROM network_operations WHERE service LIKE 'account-%' AND owner=? AND operation=? GROUP BY service").get(String(account), operation);
        if (existing && (existing.service !== service || existing.n !== parts.length)) throw new Error('Account delivery identity conflict');
        for (const [part, params] of parts.entries()) {
          if (!validRoute(operation, params)) throw new Error('Invalid account reply destination');
          const row = key(operation, part);
          const prior = operations.get(row);
          if (prior?.status === 'confirmed') {
            // An older row with no fingerprint cannot prove a new request
            // matches. Never reuse its receipt or replay a confirmed send.
            if (prior.intent !== retired(row, params)) throw new Error('Account delivery identity conflict');
            continue;
          }
          if (td ? !params.chat_id || !params.input_message_content : !params.peer || !params.message) throw new Error('Invalid account message');
          const randomId = prior ? JSON.parse(prior.intent).randomId : randomBytes(8).readBigInt64BE().toString();
          operations.enqueue({ ...row, intent: { params, randomId } });
        }
      });
    }
    async function recover(signal) {
      await Promise.all(operations.due(service, account).map(row => operations.run(row, transport, signal)));
    }
    function status(operation, part = 0) {
      const row = operations.get(key(operation, part));
      if (row) return { status: row.status, reason: row.reason, attempts: row.attempts, receipt: JSON.parse(row.receipt) };
    }
    return { ...(td ? {} : { difference: normalize => differenceReader(invoke, normalize) }), ...accountIntake({ db, transaction, now, retentionDays, account, service, enqueue, validRoute, recover, client: adapter.client, invoke }), enqueue, status, recover, cancel: (operation, part = 0) => operations.cancel(key(operation, part)) };
  };
}
