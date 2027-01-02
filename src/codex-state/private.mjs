// The task sees only work, its four transcript directories and output.
// Identity, committed SQLite databases and immutable snapshots stay on the host.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';
import { readRecord, writeEvidence } from '../recovery/evidence-file.mjs';
import { CODEX_SESSION_DIRECTORIES } from '../lib/agents/codex/sessions.mjs';
import { availableBytes } from '../lib/resources/fragment.mjs';

const sha = input => createHash('sha256').update(input).digest('hex');
const unsafe = () => Object.assign(new Error('Unverified private Codex attempt, owner or file. Retain the fork and check its host receipt.'), { code: 'UNSAFE_STORAGE' });
const optional = async file =>
  fs.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
export function privatePaths(sqlite, sessionId) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(sessionId || '')) throw unsafe();
  const root = join(sqlite + '-forks', sessionId);
  const archive = join(sqlite + '-archive', sessionId);
  return { root, archive, data: join(root, 'private'), store: join(archive, 'sqlite') };
}
function ownerId(owner) {
  if (!Number.isSafeInteger(owner) || owner <= 0) throw unsafe();
  return sha('telegram/' + owner);
}
export async function preparePrivate(sqlite, sessionId, owner) {
  const account = ownerId(owner);
  const { root, archive, data, store } = privatePaths(sqlite, sessionId);
  await prepareStorageDirectory(sqlite + '-forks');
  await prepareStorageDirectory(sqlite + '-archive');
  if (await optional(root)) throw unsafe();
  await fs.mkdir(archive, { mode: 0o700 });
  await fs.mkdir(root, { mode: 0o700 });
  const { dev, ino } = await fs.lstat(root);
  const record = { sessionId, account, dev, ino };
  await writeEvidence(archive, 'owner.json', record, { exclusive: true });
  await writeEvidence(root, '.private.json', record, { exclusive: true });
  for (const dir of [store, join(root, 'base'), join(root, 'work'), data, ...[...CODEX_SESSION_DIRECTORIES, 'output'].map(name => join(data, name))]) await fs.mkdir(dir, { mode: 0o700 });
  return join(root, 'work');
}

export async function privateAttempt(sqlite, sessionId, owner) {
  const paths = privatePaths(sqlite, sessionId);
  const { root, archive, data, store } = paths;
  const file = join(root, '.private.json');
  if (!(await optional(file))) {
    if ((await optional(data)) || (await optional(archive)) || owner !== undefined) throw unsafe();
    return null;
  }
  for (const dir of [root, archive, data, store, join(root, 'work'), ...CODEX_SESSION_DIRECTORIES.map(name => join(data, name)), join(data, 'output')]) {
    if ((await fs.realpath(dir)) !== dir || !(await fs.lstat(dir)).isDirectory()) throw unsafe();
  }
  const identity = await readRecord(file);
  const { dev, ino } = await fs.lstat(root);
  if (!identity || identity.sessionId !== sessionId || !/^[a-f0-9]{64}$/.test(identity.account) || identity.dev !== dev || identity.ino !== ino || JSON.stringify(identity) !== JSON.stringify(await readRecord(join(archive, 'owner.json'))) || (owner !== undefined && identity.account !== ownerId(owner))) throw unsafe();
  return { ...paths, identity };
}

async function checksum(path) {
  const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw unsafe();
    const hash = createHash('sha256');
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest('hex');
  } finally {
    await file.close();
  }
}
async function inventory(root, hash = true, database = false) {
  if ((await fs.realpath(root)) !== root) throw unsafe();
  const rows = [];
  async function visit(dir, depth) {
    if (depth > 48) throw unsafe();
    for (const name of (await fs.readdir(join(root, dir))).sort()) {
      const relative = join(dir, name),
        file = join(root, relative);
      const stat = await fs.lstat(file, { bigint: true });
      if (rows.length >= 50000 || stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n))) throw unsafe();
      // A read-only SQLite inspection can create a volatile shared memory
      // index or a zero-length WAL. Neither carries committed records.
      if (database && stat.isFile() && (name.endsWith('.sqlite-shm') || (!stat.size && name.endsWith('.sqlite-wal')))) continue;
      const fingerprint = hash ? (stat.isDirectory() ? null : await checksum(file)) : [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].map(String);
      rows.push([relative, stat.isDirectory() ? null : Number(stat.size), fingerprint]);
      if (stat.isDirectory()) await visit(relative, depth + 1);
    }
  }
  await visit('', 0);
  return JSON.stringify(rows);
}

// A replay verifies the stored bytes, even if a prior process died between
// the atomic rename and publishing the receipt. A changed source stays live.
export async function preservePrivate(attempt, writer) {
  const { archive, data, identity, store } = attempt;
  const before = await inventory(data, false);
  const manifest = await inventory(data);
  const digest = sha(manifest);
  const dest = join(archive, digest);
  const rows = JSON.parse(manifest);
  const bytes = rows.reduce((sum, [, size]) => sum + (size || 0), 0);
  if (!(await optional(dest))) {
    if (availableBytes(await fs.statfs(archive)) < bytes + 16777216) throw Object.assign(new Error('Insufficient private archive space'), { code: 'ENOSPC', capacity: true });
    const temp = await fs.mkdtemp(join(archive, '.import-'));
    try {
      for (const [name, size] of rows) {
        const target = join(temp, name);
        if (size === null) await fs.mkdir(target, { mode: 0o700 });
        else {
          await fs.copyFile(join(data, name), target, constants.COPYFILE_EXCL);
          const handle = await fs.open(target, 'r');
          try {
            await handle.sync();
          } finally {
            await handle.close();
          }
        }
      }
      if ((await inventory(temp)) !== manifest) throw unsafe();
      // Persist children before the parent directory and the final receipt.
      const directories = rows
        .filter(([, size]) => size === null)
        .map(([name]) => join(temp, name))
        .reverse();
      for (const directory of [...directories, temp]) {
        const handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
      await fs.rename(temp, dest);
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  }
  if ((await fs.realpath(dest)) !== dest || (await inventory(dest)) !== manifest || before !== (await inventory(data, false))) throw unsafe();
  const databaseDigest = sha(await inventory(store, true, true));
  const receipt = { ...identity, writer, digest, bytes, databaseDigest };
  await writeEvidence(archive, 'receipt.json', receipt);
  if (JSON.stringify(await readRecord(join(archive, 'receipt.json'))) !== JSON.stringify(receipt)) throw unsafe();
  // Only retire an abandoned staging copy if its complete contents are
  // independently present in this verified generation. Keep partial imports.
  for (const name of await fs.readdir(archive)) {
    if (!/^\.import-[a-zA-Z0-9]{6}$/u.test(name)) continue;
    const path = join(archive, name);
    if ((await fs.lstat(path)).isDirectory() && (await inventory(path)) === manifest) await fs.rm(path, { recursive: true });
  }
  return async () => before === (await inventory(data, false)) && databaseDigest === sha(await inventory(store, true, true)) && (await inventory(dest)) === manifest && JSON.stringify(await readRecord(join(archive, 'receipt.json'))) === JSON.stringify(receipt);
}

// Retired attempts no longer have a fork. Match the host-only identity to
// the removal record before accepting either a replay or an operator check.
export async function verifiedArchive(sqlite, removal, owner) {
  const { archive, store } = privatePaths(sqlite, removal.sessionId);
  if (!(await optional(archive))) return owner === undefined && !removal.account;
  if ((await fs.realpath(archive)) !== archive) return false;
  const identity = await readRecord(join(archive, 'owner.json'));
  const receipt = await readRecord(join(archive, 'receipt.json'));
  if (!identity || !receipt || receipt.writer !== removal.writer || !/^[a-f0-9]{64}$/u.test(receipt.digest) || !/^[a-f0-9]{64}$/u.test(identity.account)) return false;
  for (const key of ['sessionId', 'dev', 'ino', 'account']) {
    if (identity[key] !== receipt[key] || identity[key] !== removal[key]) return false;
  }
  if (owner !== undefined && identity.account !== ownerId(owner)) return false;
  return sha(await inventory(join(archive, receipt.digest))) === receipt.digest && sha(await inventory(store, true, true)) === receipt.databaseDigest;
}
