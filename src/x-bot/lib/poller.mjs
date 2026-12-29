import { openJournalWorker } from '../../lib/runtime/journal-worker.mjs';
import { mkdir } from 'node:fs/promises';
import { isId, replyText } from './api.mjs';

// Start at the current X snowflake timestamp instead of buying a history
// scan. Keep all identifiers as decimal strings, including in SQLite.
export function initialCursor(now) {
  return ((BigInt(now) - 1288834974657n) << 22n).toString();
}

export async function openPoller({ directory, botId, sinceId = initialCursor(Date.now()), x, parse, connect, dryRun = false, log = console.log, now = Date.now }) {
  if (!isId(botId) || !isId(sinceId)) throw new Error('Invalid X bot or starting mention ID');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const { request, close } = await openJournalWorker(new URL('./journal-worker.mjs', import.meta.url), { directory, botId, dryRun, sinceId });
  async function intake() {
    const mentions = await x.mentions(await request('cursor'));
    for (const mention of mentions) {
      const issueUrl = parse(mention);
      if (!(await request('claim', { id: mention.id, author_id: mention.author_id }, Boolean(issueUrl), now()))) continue;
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
      await request('record', mention.id, task.id);
      log(`[x-bot] Queued mention ${mention.id}`);
    }
  }

  async function followTasks() {
    const pending = await request('pending');
    if (!pending.length || dryRun) return;
    const client = await connect();
    for (const { mention, task } of pending) {
      let status;
      try {
        ({ status } = await client.task(task));
      } catch (error) {
        if (error.status === 404) await request('remove', mention);
        log(`[x-bot] Task lookup failed for ${mention} (${error.status ?? 'connection error'})`);
        continue;
      }
      // Claim the one paid write durably before sending. A lost response or
      // restart cannot distinguish an accepted write from a dropped one.
      if (!replyText(status) || !(await request('remove', mention))) continue;
      try {
        await x.reply(mention, status);
        log(`[x-bot] Replied to ${mention} (${status})`);
      } catch (error) {
        log(`[x-bot] Reply to ${mention} unconfirmed, will not resend (${error.message})`);
      }
    }
  }

  return {
    close,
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
