import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

export const CODEX_LAST_MESSAGE_MAX_BYTES = 1024 * 1024;
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const changed = () => new Error('Codex final message is not a stable regular file. Inspect the attempt log.');

// Keep the same descriptor and bound every read, including growth between
// inspection and reading. Never report a partial read as a complete message.
export async function readCodexLastMessage(lastMessageFile) {
  try {
    const before = await fs.lstat(lastMessageFile);
    if (!before.isFile() || before.nlink !== 1) throw changed();
    const handle = await fs.open(lastMessageFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!sameFile(before, info) || !info.isFile() || info.nlink !== 1) throw changed();
      const data = Buffer.alloc(Math.min(info.size, CODEX_LAST_MESSAGE_MAX_BYTES));
      for (let offset = 0; offset < data.length;) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) throw changed();
        offset += bytesRead;
      }
      const after = await fs.lstat(lastMessageFile);
      if (!sameFile(info, after) || info.size !== after.size || info.ctimeMs !== after.ctimeMs || after.nlink !== 1) throw changed();
      const notice = info.size > data.length ? `\n…[last message truncated: ${info.size} bytes before cleanup]` : '';
      return { lastMessage: data.toString('utf8').trim() + notice, readError: null };
    } finally {
      await handle.close();
    }
  } catch (readError) {
    return { lastMessage: null, readError };
  }
}

// Each attempt owns a private directory. Prepared commands must remain
// runnable. Other exits clean only the two known files, even on setup failure.
export async function withCodexAttemptFiles(prefix, run, log) {
  const dir = await fs.mkdtemp(prefix);
  const promptFile = path.join(dir, 'prompt.txt');
  const lastMessageFile = path.join(dir, 'last-message.txt');
  let result, owner;
  try {
    owner = await fs.lstat(dir);
    result = await run({ promptFile, lastMessageFile });
    return result;
  } finally {
    if (!result?.preparedOnly) await removeAttempt({ owner, dir, promptFile, lastMessageFile, log });
  }
}

async function removeAttempt({ owner, dir, promptFile, lastMessageFile, log }) {
  try {
    if (!owner || !sameFile(owner, await fs.lstat(dir))) throw changed();
    const removed = await Promise.allSettled([promptFile, lastMessageFile].map(file => fs.rm(file, { force: true })));
    await fs.rmdir(dir);
    if (removed.some(r => r.status === 'rejected')) throw changed();
  } catch {
    const message = 'Codex temporary file cleanup was not confirmed. Check the private attempt directory before removing any leftover files.';
    try {
      await log(message, { level: 'warning' });
    } catch {
      console.warn(message);
    }
  }
}
