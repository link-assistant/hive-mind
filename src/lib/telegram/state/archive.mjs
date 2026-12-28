// Optional original Bot API update pages from a separately trusted archive.
// Authority is separate from bot credentials and never inferred from logs.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { open, constants } from 'node:fs/promises';
import { join } from 'node:path';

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
    if (page.after !== after || !Array.isArray(page.records) || page.records.length > limit) throw new Error('Invalid archive scope or review time');
    return page.records.map(({ update, current, authorized, priorEffect }) => {
      if (current !== true || authorized !== true || priorEffect !== 'absent' || !Number.isSafeInteger(update.update_id) || !update.message || Object.keys(update).length !== 2 || update.message.edit_date || update.message.date * 1000 > page.checked) throw new Error('Archive replay unsafe');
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
  return history;
}
