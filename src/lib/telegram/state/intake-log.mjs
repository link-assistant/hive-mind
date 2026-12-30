/* eslint-disable no-await-in-loop -- cap both open file descriptors and I/O per reconciliation */
import { open, constants, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveBotLogDir, retainedBotLogs } from './logger.mjs';

// Logs can quote arbitrary messages. Only correlate with a receipt captured
// directly from Telegram. Text, IDs, and even a complete quoted update are
// never themselves authority for dispatch.
export async function scanIntakeLog(db, bot, dir = resolveBotLogDir()) {
  const names = retainedBotLogs(await readdir(dir));
  const cursor = db.prepare('SELECT position,stamp FROM scans WHERE bot=? AND file=?');
  const advance = db.prepare('INSERT OR REPLACE INTO scans VALUES(?,?,?,?)');
  let unreadable = 0;
  let budget = 256 * 1024;
  for (const name of names.slice(0, 128)) {
    if (!budget) break;
    let file;
    try {
      file = await open(join(dir, name), constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (error) {
      // Rotation can legitimately move a file after the directory listing.
      if (error.code !== 'ENOENT') unreadable++;
      continue;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()) || stat.mode & 0o022) {
        unreadable++;
        continue;
      }
      const key = stat.dev + '-' + stat.ino;
      const prior = cursor.get(bot, key);
      const start = prior && prior.position <= stat.size && prior.stamp <= stat.mtimeMs ? prior.position : 0;
      if (start >= stat.size) continue;
      const buffer = Buffer.alloc(Math.min(budget, stat.size - start));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
      budget -= bytesRead;
      let end = buffer.lastIndexOf(10, bytesRead - 1) + 1;
      if (!end && bytesRead < 256 * 1024) continue;
      if (!end) end = bytesRead;
      for (const line of buffer.toString('utf8', 0, end).split('\n')) {
        const held = /Handler .{1,120} held update (\d+) in chat .{1,48} \(\/\w+\)/.exec(line);
        const original = / EVENT intake_received \{"bot":(\d+),"update":(\d+)\}$/.exec(line);
        if (original && Number(original[1]) !== bot) continue;
        const update = Number(original?.[2] || held?.[1]);
        if (!Number.isSafeInteger(update)) continue;
        db.prepare('INSERT OR IGNORE INTO clues VALUES(?,?,?)').run(bot, update, original ? 'receipt missing' : 'handler outcome unknown');
      }
      advance.run(bot, key, start + end, stat.mtimeMs);
    } finally {
      await file.close();
    }
  }
  db.prepare('DELETE FROM clues WHERE bot=? AND EXISTS(SELECT 1 FROM receipts r WHERE r.bot=clues.bot AND r.id=clues.id)').run(bot);
  if (unreadable) throw Object.assign(new Error('Unreadable or unsafe receipt logs (' + unreadable + ')'), { code: 'INCOMPLETE_LOG_SCAN' });
}
