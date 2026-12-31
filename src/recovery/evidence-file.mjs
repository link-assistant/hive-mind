import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';

export async function writeEvidence(directory, name, data, { exclusive = false } = {}) {
  await prepareStorageDirectory(directory);
  const temporary = join(directory, '.' + randomUUID());
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(data) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    if (exclusive) {
      await link(temporary, join(directory, name));
      await unlink(temporary);
    } else await rename(temporary, join(directory, name));
    const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export async function readRecord(path, { legacy = false, maxBytes = 16384 } = {}) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes || stat.nlink !== 1) return;
    const bytes = Buffer.alloc(stat.size);
    if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== stat.size || (!legacy && bytes.at(-1) !== 10)) return;
    return JSON.parse(bytes.toString());
  } finally {
    await file?.close();
  }
}
