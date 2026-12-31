/** Publish the exact incoming snapshot as the next baseline, even if the
 * worker exits between committing the host transaction and the rename. */
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream, constants } from 'node:fs';
import { inspectFile, inspectSet, openDatabase } from './sqlite.mjs';

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { flags: constants.O_NOFOLLOW | constants.O_RDONLY })) hash.update(chunk);
  return hash.digest('hex');
}
export async function recordCheckpoint(db, original, file) {
  const next = original + '.next';
  await fs.rename(file, next);
  const handle = await fs.open(next, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  // Keep this receipt in the private ID mapping database, never in the
  // vendor schema. It commits with the map used to resolve local IDs.
  db.exec('CREATE TABLE IF NOT EXISTS identity.hive_checkpoint (id INTEGER PRIMARY KEY, digest TEXT NOT NULL)');
  db.prepare('INSERT OR REPLACE INTO identity.hive_checkpoint VALUES(1,?)').run(await digest(next));
}

export async function recoverCheckpoint(identities, original, target) {
  const next = original + '.next';
  const pending = await inspectFile(next);
  const files = await inspectSet(identities);
  if (!files.length) {
    if (pending) throw new Error('Missing Codex SQLite checkpoint identity');
    return;
  }
  if (files[0].suffix !== '') throw new Error('Incomplete Codex SQLite checkpoint identity');
  const db = openDatabase(identities, false);
  try {
    const receipt = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='hive_checkpoint'").get() && db.prepare('SELECT digest FROM hive_checkpoint WHERE id=1').get();
    if (receipt) {
      const file = pending ? next : original;
      if (!(await inspectFile(target)) || !(await inspectFile(file)) || (await digest(file)) !== receipt.digest) throw new Error('Unverified Codex SQLite checkpoint. Retaining the fork.');
      if (pending) await fs.rename(next, original);
      db.exec('DELETE FROM hive_checkpoint WHERE id=1');
    } else if (pending) {
      // A staged snapshot without a committed receipt may be the result of
      // an interrupted multi-file WAL commit. Never replay an ambiguous delta.
      throw new Error('Incomplete Codex SQLite commit. Retaining the staged delta for verification.');
    }
  } finally {
    db.close();
  }
}

// On first creation there is no main transaction or ID map. Keep the
// private publication link until the baseline is in place. Its inode proves
// which file won creation, even if newer edits have already arrived.
export async function recoverCreation(original, target) {
  const link = original + '.publish';
  const stat = await fs.lstat(link).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Unsafe Codex database publication link');
  const current = await fs.lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const next = original + '.first';
  if (current && current.dev === stat.dev && current.ino === stat.ino) {
    if (stat.nlink !== 2) throw new Error('Unsafe Codex database publication link count');
    if (await inspectFile(next)) await fs.rename(next, original);
    else if (!(await inspectFile(original))) throw new Error('Missing first Codex SQLite baseline');
  } else {
    if (stat.nlink !== 1) throw new Error('Unverified Codex database publication');
    await fs.rm(next, { force: true });
  }
  await fs.unlink(link);
}
