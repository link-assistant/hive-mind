import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';
import { verifiedArchive } from './private.mjs';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { readRecord } from '../recovery/evidence-file.mjs';

export const receiptPath = (sqlite, id) => join(sqlite, '.maintenance', 'settled', id + '.json');
export async function clearRemoval(sqlite, id) {
  await prepareStorageDirectory(join(sqlite, '.maintenance', 'settled'));
  await fs.rm(receiptPath(sqlite, id), { force: true });
}

export async function confirmedRemoval(sqlite, id, identity, owner) {
  const absent = async () =>
    fs.lstat(join(sqlite + '-forks', id)).then(
      () => false,
      error => error.code === 'ENOENT'
    );
  if (!(await absent())) return false;
  const path = receiptPath(sqlite, id);
  const receipt = await readRecord(path).catch(() => null);
  if (receipt?.sessionId !== id || !Number.isSafeInteger(receipt.dev) || !Number.isSafeInteger(receipt.ino) || !Number.isSafeInteger(receipt.verifiedAt) || receipt.verifiedAt <= 0 || receipt.verifiedAt > Date.now() || !['merged', 'unchanged'].includes(receipt.outcome)) return false;
  if (identity && (identity.ino !== receipt.ino || identity.dev !== receipt.dev || (identity.writer !== undefined && identity.writer !== receipt.writer))) return false;
  if (!(await verifiedArchive(sqlite, receipt, owner).catch(() => false))) return false;
  return (await fs.realpath(path)) === path && (await absent());
}
