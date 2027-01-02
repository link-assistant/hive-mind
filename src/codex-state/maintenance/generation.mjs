// This receipt lives outside the task mount. Only an unchanged generation
// under history.lock may skip a repeated finalization after notification.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export async function generation(directory) {
  const hash = createHash('sha256');
  for (const name of (await fs.readdir(directory)).sort()) {
    const info = await fs.lstat(path.join(directory, name), { bigint: true });
    if (info.isDirectory() && (name === '.maintenance' || name.startsWith('.index-audit-'))) continue;
    if (!info.isFile() || info.nlink !== 1n) return null;
    // SHM is a derived cache. A reader may materialize an empty WAL.
    if (name.endsWith('.sqlite-shm') || (name.endsWith('.sqlite-wal') && !info.size)) continue;
    hash.update(JSON.stringify([name, String(info.dev), String(info.ino), String(info.size), String(info.mtimeNs), String(info.ctimeNs)]));
  }
  return hash.digest('hex');
}

async function confirmed(file, expected) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!handle) return false;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== expected.length) return false;
    const bytes = Buffer.alloc(expected.length);
    return (await handle.read(bytes)).bytesRead === bytes.length && bytes.toString() === expected;
  } finally {
    await handle.close();
  }
}

export async function mergeGeneration({ root, baseline, work, sqlite, writer }, merge) {
  const file = path.join(root, '.merged-generation');
  let before = await generation(work);
  const receipt = async () => {
    const base = await generation(baseline);
    const host = await generation(sqlite);
    return before && base && host ? JSON.stringify([before, base, host, writer]) : null;
  };
  const current = await receipt();
  if (current && (await confirmed(file, current))) return before;
  await merge();
  if (!before) return;
  // A verified index repair can modify work. Check a fresh snapshot
  // against the advanced baseline once. Never loop on an active writer.
  const after = await generation(work);
  if (after !== before) {
    before = after;
    await merge();
    if (!before || (await generation(work)) !== before) throw new Error('Codex work changed during merge. Retaining the fork.');
  }
  const result = await receipt();
  if (!result) return before;
  const temp = path.join(root, '.receipt-' + randomUUID());
  try {
    await fs.writeFile(temp, result, { flag: 'wx', mode: 0o600, flush: true });
    await fs.rename(temp, file);
    return before;
  } finally {
    await fs.rm(temp, { force: true });
  }
}
