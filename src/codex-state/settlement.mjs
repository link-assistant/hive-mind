import { writerGeneration } from './writer.mjs';
import { databaseCapacity } from './capacity.mjs';
import { historyBusy } from './maintenance/queue.mjs';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { codexStatePaths } from './shared.mjs';

const filename = '.settlement.json';
const attempts = 5;
export async function readSettlement(root) {
  const handle = await fs.open(path.join(root, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) throw new Error('Unsafe settlement receipt');
    const record = JSON.parse(await handle.readFile('utf8'));
    if (!Number.isSafeInteger(record.attempt) || record.attempt < 1 || !['docker', 'local'].includes(record.kind) || !['pending', 'failed', 'exhausted', 'retained', 'quarantined'].includes(record.status) || !Number.isFinite(record.retryAt)) throw new Error('Invalid settlement receipt');
    const current = await writerGeneration(root);
    if (record.writer === undefined ? !current.includes(':') : record.writer !== current) throw new Error('Stale Codex writer receipt');
    return record;
  } finally {
    await handle.close();
  }
}

// A periodic poll may wake a known admission failure before its retry
// deadline. Arbitrary write failures, pending operations and SQLite errors
// still observe the full backoff. Admission and owner checks run again.
export async function settlementDue(root, record, now = Date.now()) {
  if (!record) return true;
  if (['exhausted', 'quarantined'].includes(record.status)) return false;
  if (record.retryAt <= now) return true;
  if (record.status !== 'failed' || !(now >= record.startedAt + 5000)) return false;
  const parent = path.dirname(root);
  if (!parent.endsWith('-forks')) return false;
  const sqlite = parent.slice(0, -'-forks'.length);
  try {
    if (record.waitFor === 'capacity') {
      const work = path.join(root, 'work');
      if ((await fs.realpath(work)) !== work || (await fs.realpath(sqlite)) !== sqlite) return false;
      await databaseCapacity(sqlite, work);
      return true;
    }
    if (record.waitFor === 'history.lock') {
      const directory = path.join(sqlite, '.maintenance');
      return !(await historyBusy(directory));
    }
  } catch {
    // Missing or inconclusive evidence never shortens the delay.
  }
  return false;
}

async function write(root, record) {
  if (record.writer !== (await writerGeneration(root))) throw new Error('Codex writer changed during settlement');
  const temporary = path.join(root, '.settlement-' + randomUUID());
  try {
    await fs.writeFile(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
    await fs.rename(temporary, path.join(root, filename));
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

// Written only after disposal or the monitor's last-writer check. Neither
// a directory's age nor a missing task record proves it is safe to merge.
export async function settle(root, owner, kind, operation, legacyIdentity) {
  if ((await fs.realpath(root)) !== root) throw new Error('Unsafe settlement directory');
  const previous = await readSettlement(root);
  const attempt = (previous?.status === 'retained' ? 0 : (previous?.attempt ?? 0)) + 1;
  const record = { kind, owner, writer: await writerGeneration(root), attempt, legacyIdentity, firstSeenAt: previous?.firstSeenAt ?? previous?.startedAt ?? Date.now(), startedAt: Date.now(), status: 'pending', retryAt: Date.now() + 60000 };
  await write(root, record);
  try {
    const result = await operation();
    // Non-retained successful forks have already been deleted.
    if (result) {
      try {
        const files = await fs.readdir(path.join(root, 'work'));
        const quarantined = files.some(name => name.startsWith('.quarantine-'));
        await write(root, { ...record, status: quarantined ? 'quarantined' : 'retained', retryAt: 0, ...(quarantined && { cause: 'QUARANTINED_HISTORY' }) });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return result;
  } catch (error) {
    const cause = error.errcode != null ? 'SQLITE_' + error.errcode : error.code || (/Incompatible Codex schemas/.test(error.message) ? 'SCHEMA_MISMATCH' : 'UNVERIFIED');
    const transient = ['EAGAIN', 'EIO', 'ENOSPC', 'EBUSY', 'ETIMEDOUT', 'SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_5', 'SQLITE_6'].includes(cause);
    const waitFor = error.capacity ? 'capacity' : error.category === 'contention' && error.lock === 'history.lock' && cause === 'ETIMEDOUT' ? 'history.lock' : undefined;
    const delay = Math.min(3600000, Math.ceil(30000 * (1 + Math.random() * 0.2) * 2 ** Math.min(7, attempt - 1)));
    await write(root, { ...record, waitFor, status: !transient && attempt >= attempts ? 'exhausted' : 'failed', cause, retryAt: Date.now() + delay }).catch(() => {});
    throw error;
  }
}

export async function settlementHealth(homeDir = os.homedir(), active = new Set(), identities) {
  const directory = codexStatePaths(homeDir).sqlite + '-forks';
  const forks = [];
  try {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const root = path.join(directory, entry.name);
      try {
        if ((await fs.realpath(root)) !== root) throw new Error('Unsafe fork');
        const { dev, ino } = await fs.lstat(root);
        if (identities) identities.set(entry.name, { dev, ino, writer: await writerGeneration(root) });
        const record = await readSettlement(root);
        const started = record?.firstSeenAt ?? record?.startedAt ?? (await fs.stat(root)).mtimeMs;
        const { bytes, storage } = await forkStorage(root);
        forks.push({ sessionId: entry.name, owner: record?.owner ?? entry.name, ageMs: Math.max(0, Date.now() - started), bytes, storage, status: record?.status ?? (active.has(entry.name) ? 'active' : 'unconfirmed'), attempt: record?.attempt, cause: record?.cause, retryAt: record?.retryAt });
      } catch (error) {
        // An incomplete pair is evidence of unresolved work too. A missing
        // base, work or WAL does not prove the whole fork was retired.
        if (error.code !== 'ENOENT' || (await fs.lstat(root).catch(e => e.code !== 'ENOENT'))) forks.push({ sessionId: entry.name, owner: entry.name, status: 'unreadable' });
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') return { degraded: true, unavailable: true, forks };
  }
  const backlog = forks.filter(fork => ['failed', 'exhausted', 'quarantined', 'unreadable', 'unconfirmed'].includes(fork.status) || (fork.status === 'pending' && fork.ageMs > 600000));
  return { forks, backlog: backlog.length, oldestMs: backlog.reduce((age, row) => Math.max(age, row.ageMs || 0), 0), degraded: backlog.length > 0 };
}

// Summarize paths without exposing transcript names or file contents.
// The component totals partition logical bytes. Sidecars and mappings are
// subsets, not extra reservations. Never follow a link in a task mount.
async function forkStorage(root) {
  const storage = { base: 0, work: 0, private: 0, staging: 0, quarantine: 0, control: 0, wal: 0, shm: 0, journal: 0, mapping: 0, files: 0 };
  let bytes = 0,
    entries = 0;
  const visit = async (directory, part, depth) => {
    if (depth > 50 || (await fs.realpath(directory)) !== directory) throw new Error('Unsafe inventory directory');
    const dir = await fs.opendir(directory);
    for await (const entry of dir) {
      if (++entries > 100000) throw new Error('Fork inventory too large');
      const name = entry.name;
      const file = path.join(directory, name);
      const category = name.startsWith('.quarantine-') ? 'quarantine' : depth ? part : ['base', 'work', 'private'].includes(name) ? name : name.startsWith('merge-') ? 'staging' : 'control';
      if (entry.isDirectory()) await visit(file, category, depth + 1);
      else {
        const stat = await fs.lstat(file);
        if (!stat.isFile()) throw new Error('Unknown fork entry');
        storage.files++;
        storage[category] += stat.size;
        bytes += stat.size;
        for (const suffix of ['wal', 'journal', 'shm']) if (name.endsWith('.sqlite-' + suffix)) storage[suffix] += stat.size;
        if (name.endsWith('.sqlite.ids')) storage.mapping += stat.size;
      }
    }
  };
  for (const part of ['base', 'work']) if (!(await fs.lstat(path.join(root, part))).isDirectory()) throw new Error('Missing directory');
  await visit(root, 'control', 0);
  return { bytes, storage };
}
