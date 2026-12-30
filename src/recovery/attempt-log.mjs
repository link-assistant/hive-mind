import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

// A retained container appends to the same file. Freeze the byte range BEFORE
// launching, even though publication waits until after the Telegram update.
export async function captureAttemptLog(path, start = 0) {
  if (typeof path !== 'string' || !path || !Number.isSafeInteger(start) || start < 0) return null;
  try {
    const file = await lstat(path);
    const { dev, ino, size: end } = file;
    if (!file.isFile() || !Number.isSafeInteger(end) || end < start) return null;
    return { path, dev, ino, start, end };
  } catch {
    return null;
  }
}

// Match only the successful terminal output of attachLogToGitHub, including
// inline comments. A failed upload, quoted example or older attempt doesn't count.
const posted = /^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z )?(?:\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] )?(?:\[INFO\] )?[ \t]*(?:✅ Solution draft|📎 (?:Failure|Finished-with-errors|Usage-limit execution)) log uploaded to Pull Request as (?:comment \(id=|(?:private|public) (?:Gist|Repository)(?: \([1-9]\d* (?:parts|chunks)\))? \(comment id=)[1-9]\d*\)\r?\n/mu;

export async function uploadAttemptLog(range, options, upload) {
  if (!range) return false;
  const { path, start, end, dev, ino } = range;
  if (typeof path !== 'string' || !path || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) return false;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let directory;
  try {
    const current = await file.stat();
    if (!current.isFile() || current.dev !== dev || current.ino !== ino || current.size < end) throw new Error('Recovery log was replaced or truncated');
    directory = await mkdtemp(join(tmpdir(), 'hive-mind-recovery-'));
    const logFile = join(directory, 'session.log');
    // Scan while copying. Later output can push a successful upload out of
    // any fixed tail. Retain only a possible split marker, never a huge line.
    let published = false;
    async function* copyAttempt() {
      let carry = Buffer.alloc(0);
      for await (const chunk of file.createReadStream({ start, end: end - 1 })) {
        const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk;
        if (posted.test(bytes.toString())) {
          published = true;
          return;
        }
        const line = bytes.subarray(bytes.lastIndexOf(10) + 1);
        carry = line.length > 1024 ? Buffer.from('…') : line;
        yield chunk;
      }
    }
    await pipeline(copyAttempt(), createWriteStream(logFile, { mode: 0o600 }));
    if (published) return true;
    if ((await stat(logFile)).size !== end - start) throw new Error('Incomplete recovery log');
    return await upload({ ...options, logFile });
  } finally {
    await file.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
