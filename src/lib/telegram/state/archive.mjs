// Optional original Bot API update pages from a separately trusted archive.
// Authority is separate from bot credentials and never inferred from logs.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { open, constants, lstat, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { matchesMessage, renderedPayload, receiptRequest } from './receipt-proof.mjs';

async function privateFile(path, limit) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > limit || stat.uid !== process.getuid?.()) throw new Error('Unsafe archive file');
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead !== stat.size) throw new Error('Incomplete archive page');
    return buffer;
  } finally {
    await handle.close();
  }
}

// Apply the producer's route and ordering rules to independently produced pages too.
function archiveValidator(chat, topic, after, checked) {
  let last = after;
  const ids = new Set();
  return update => {
    const m = update?.message;
    if (!Number.isSafeInteger(update?.update_id) || Object.keys(update).length !== 2 || m?.chat?.id !== chat || (m.message_thread_id ?? 0) !== topic || m.edit_date || !Number.isSafeInteger(m.date) || m.date < 0 || m.date * 1000 > checked || !Number.isSafeInteger(m.message_id) || m.message_id <= last) throw new Error('Invalid archive scope or revision');
    if (ids.has(update.update_id)) throw new Error('Archive identity changed');
    ids.add(update.update_id);
    last = m.message_id;
  };
}

export function trustedArchive(env = process.env, now = Date.now) {
  const dir = env.HIVE_MIND_TELEGRAM_ARCHIVE;
  if (!dir) return;
  const scopes = new Set(env.HIVE_MIND_TELEGRAM_ARCHIVE_SCOPES?.split(','));
  const secret = env.HIVE_MIND_TELEGRAM_ARCHIVE_KEY_FILE;
  if (!secret || !scopes.size || env.HIVE_MIND_TELEGRAM_ARCHIVE_CONSENT !== '1') throw new Error('Archive recovery requires consent, scopes and a protected key file');
  async function signedPage({ bot, chat, topic, signal }, name) {
    const scope = [bot, chat, topic].join('_');
    if (!scopes.has(scope)) return;
    const key = await privateFile(secret, 4096);
    if (key.length < 32) throw new Error('Missing archive credential');
    const file = join(dir, name + '.json');
    const bytes = await privateFile(file, 1024 * 1024).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!bytes) return;
    const { page, mac } = JSON.parse(bytes);
    const expected = createHmac('sha256', key).update(JSON.stringify(page)).digest();
    if (!/^[0-9a-f]{64}$/.test(mac) || !timingSafeEqual(expected, Buffer.from(mac, 'hex'))) throw new Error('Unverified archive page');
    const age = now() - page.checked;
    if (page.bot !== bot || page.chat !== chat || page.topic !== topic || !Number.isSafeInteger(page.checked) || age < 0 || age > 300000) throw new Error('Invalid archive scope or review time');
    signal?.throwIfAborted();
    return page;
  }
  async function history(query) {
    const { bot, chat, topic, after, limit } = query;
    const page = await signedPage(query, [bot, chat, topic, after].join('_'));
    if (!page) return [];
    if (page.after !== after || !Array.isArray(page.records) || page.records.length > 100 || page.records.length > limit) throw new Error('Invalid archive scope or review time');
    const validate = archiveValidator(chat, topic, after, page.checked);
    return page.records.map(({ update, current, authorized, priorEffect }) => {
      if (current !== true || authorized !== true || priorEffect !== 'absent') throw new Error('Archive replay unsafe');
      validate(update);
      return update;
    });
  }
  history.scopes = bot =>
    [...scopes]
      .map(scope => scope.split('_').map(Number))
      .filter(([id]) => id === bot)
      .map(([, chat, topic]) => ({ chat, topic }));
  history.receipt = async query => {
    if (!/^[0-9a-f]{64}$/.test(query.key)) return;
    const page = await signedPage(query, 'receipt-' + query.key);
    if (page?.key === query.key && page.method === query.method) return page.messages;
  };
  // Producer API. Require a separate trusted connector to inspect the
  // original update or exact accepted attempt. Never sign the input alone.
  function scopeOf({ bot, chat, topic }) {
    const scope = [bot, chat, topic].join('_');
    if (![bot, chat, topic].every(Number.isSafeInteger) || !scopes.has(scope)) throw new Error('Unauthorized archive scope');
    return scope;
  }
  async function publish(name, page) {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new Error('Unsafe archive directory');
    const key = await privateFile(secret, 4096);
    if (key.length < 32) throw new Error('Missing archive credential');
    const mac = createHmac('sha256', key).update(JSON.stringify(page)).digest('hex');
    const data = Buffer.from(JSON.stringify({ page, mac }));
    if (data.length > 1024 * 1024 || now() - page.checked > 300000) throw new Error('Archive page exceeds limits');
    const tmp = join(dir, '.pending-' + randomUUID());
    const handle = await open(tmp, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, join(dir, name + '.json'));
    } finally {
      await rm(tmp, { force: true });
    }
  }
  history.publishHistory = async ({ bot, chat, topic, after }, updates, review) => {
    const scope = scopeOf({ bot, chat, topic });
    if (!Number.isSafeInteger(after) || after < 0 || !Array.isArray(updates) || updates.length > 100 || typeof review !== 'function') throw new Error('Invalid archive page');
    const checked = now();
    const validate = archiveValidator(chat, topic, after, checked);
    const records = [];
    for (const update of JSON.parse(JSON.stringify(updates))) {
      validate(update);
      // eslint-disable-next-line no-await-in-loop -- bounded ordered reviews respect the archive request budget
      const { authorized, current, priorEffect } = await review({ bot, update: globalThis.structuredClone(update) });
      if (authorized !== true || current !== true || priorEffect !== 'absent') throw new Error('Archive replay unsafe');
      records.push({ authorized, current, priorEffect, update });
    }
    await publish(scope + '_' + after, { bot, chat, topic, after, checked, records });
  };
  history.publishReceipt = async (query, verify) => {
    const { bot, chat, topic, key, method, count } = query;
    scopeOf({ bot, chat, topic });
    const checked = now();
    if (!/^[0-9a-f]{64}$/.test(key) || typeof method !== 'string' || !(method === 'sendMediaGroup' ? Number.isSafeInteger(count) && count >= 2 && count <= 10 : count === 1)) throw new Error('Invalid receipt request');
    const expected = query.intent && receiptRequest(query);
    if (!expected || Object.entries(expected).some(([field, value]) => query[field] !== value)) throw new Error('Invalid receipt operation');
    const payload = globalThis.structuredClone(query.intent.payload ?? query.intent);
    const proof = await verify(globalThis.structuredClone(query));
    if (proof?.unique !== true || proof.key !== key || !Array.isArray(proof.messages) || proof.messages.length !== count) throw new Error('Unverified receipt');
    const messages = proof.messages.map((m, index) => {
      // Independent evidence must include the full route even for copyMessage.
      if (!matchesMessage(m, renderedPayload(payload, query.checkpoint), false, method === 'copyMessage' ? 'sendMessage' : method, bot, { independent: true, index })) throw new Error('Invalid receipt route');
      return m.message_id;
    });
    if (new Set(messages).size !== count) throw new Error('Duplicate receipt');
    await publish('receipt-' + key, { bot, chat, topic, key, method, checked, messages });
  };
  return history;
}
