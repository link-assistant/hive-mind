import { DatabaseSync } from 'node:sqlite';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isId, replyText } from './api.mjs';

// Start at the current X snowflake timestamp instead of buying a history
// scan. Keep all identifiers as decimal strings, including in SQLite.
export function initialCursor(now) {
  return ((BigInt(now) - 1288834974657n) << 22n).toString();
}

export async function openPoller({ directory, botId, sinceId = initialCursor(Date.now()), x, parse, connect, dryRun = false, log = console.log, now = Date.now }) {
  if (!isId(botId) || !isId(sinceId)) throw new Error('Invalid X bot or starting mention ID');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, `x-bot-${botId}${dryRun ? '-dry-run' : ''}.sqlite`), { timeout: 5000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS cursor (id INTEGER PRIMARY KEY, since_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cooldown (author TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS pending (mention TEXT PRIMARY KEY, task TEXT UNIQUE NOT NULL);
  `);
  db.prepare('INSERT OR IGNORE INTO cursor VALUES (1, ?)').run(sinceId);
  const cursor = () => db.prepare('SELECT since_id FROM cursor').get().since_id;

  function claim(mention, url) {
    db.exec('BEGIN IMMEDIATE');
    try {
      let accepted = false;
      if (BigInt(mention.id) > BigInt(cursor())) {
        db.prepare('UPDATE cursor SET since_id = ?').run(mention.id);
        if (url) {
          const time = now();
          db.prepare('DELETE FROM cooldown WHERE expires <= ?').run(time);
          accepted = db.prepare('INSERT OR IGNORE INTO cooldown VALUES (?, ?)').run(mention.author_id, time + 3600000).changes === 1;
        }
      }
      db.exec('COMMIT');
      return accepted;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  async function intake() {
    const mentions = await x.mentions(cursor());
    for (const mention of mentions) {
      const issueUrl = parse(mention);
      if (!claim(mention, issueUrl)) continue;
      if (dryRun) {
        log(`[x-bot] Dry run: ${mention.id} would enqueue ${issueUrl} and reply on success: ${replyText('completed')}`);
        continue;
      }
      let task;
      try {
        task = await (await connect()).enqueue('solve', { issueUrl });
      } catch (error) {
        log(`[x-bot] Enqueue failed for ${mention.id} (${error.status ?? 'connection error'})`);
        continue;
      }
      db.prepare('INSERT INTO pending VALUES (?, ?)').run(mention.id, task.id);
      log(`[x-bot] Queued mention ${mention.id}`);
    }
  }

  async function followTasks() {
    const pending = db.prepare('SELECT * FROM pending').all();
    if (!pending.length || dryRun) return;
    const client = await connect();
    const remove = db.prepare('DELETE FROM pending WHERE mention = ?');
    for (const { mention, task } of pending) {
      let status;
      try {
        ({ status } = await client.task(task));
      } catch (error) {
        if (error.status === 404) remove.run(mention);
        log(`[x-bot] Task lookup failed for ${mention} (${error.status ?? 'connection error'})`);
        continue;
      }
      // Claim the one paid write durably before sending. A lost response or
      // restart cannot distinguish an accepted write from a dropped one.
      if (!replyText(status) || !remove.run(mention).changes) continue;
      try {
        await x.reply(mention, status);
        log(`[x-bot] Replied to ${mention} (${status})`);
      } catch (error) {
        log(`[x-bot] Reply to ${mention} unconfirmed, will not resend (${error.message})`);
      }
    }
  }

  return {
    close: () => db.close(),
    async poll() {
      // A mentions outage must not delay replies to already accepted work.
      try {
        await intake();
      } finally {
        await followTasks();
      }
    },
  };
}
