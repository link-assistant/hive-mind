/**
 * Where a start-command task was launched from: host name and PID namespace
 * (issue #4261, Section 11.1).
 *
 * start-command stores the PID of the task wrapper in its execution record, but
 * not the PID namespace that PID belongs to. hive-telegram-bot usually runs in
 * its own container, so its wrappers' PIDs mean nothing in the host or in a
 * workspace container that shares the same `~/.start-command` store. A stale
 * check from there sees every live task as "process no longer running".
 *
 * The bot therefore writes a small owner file next to the store when it
 * launches a task, and `hive-manager tasks cleanup-dry-run` only trusts a
 * missing PID when the owner file says the PID was recorded in the current
 * host and PID namespace.
 *
 * Everything here is async because the writer runs inside the bot process.
 */
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TASK_OWNER_DIRECTORY = 'hive-mind-task-owners';
const OWNER_FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWNER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_OWNER_BYTES = 4096;

/** `readlink /proc/self/ns/pid`, e.g. `pid:[4026531836]`, or null off Linux. */
export async function readCurrentPidNamespace({ fsImpl = fsp } = {}) {
  try {
    return await fsImpl.readlink('/proc/self/ns/pid');
  } catch {
    return null;
  }
}

/** Identity of the current process for owner comparisons. */
export async function currentTaskOwner({ fsImpl = fsp, hostname = os.hostname, pid = process.pid } = {}) {
  return { hostname: hostname(), pidNamespace: await readCurrentPidNamespace({ fsImpl }), pid };
}

/** The start-command store folder (`START_APP_FOLDER` or `~/.start-command`). */
export function resolveStartCommandFolder(env = process.env, homedir = os.homedir) {
  const explicit = String(env.START_APP_FOLDER || '').trim();
  if (explicit) return explicit;
  return path.join(homedir(), '.start-command');
}

function ownerPath(folder, uuid) {
  return path.join(folder, TASK_OWNER_DIRECTORY, `${uuid}.json`);
}

async function pruneOwnerFiles(directory, { fsImpl, now }) {
  let names;
  try {
    names = await fsImpl.readdir(directory);
  } catch {
    return;
  }
  for (const name of names) {
    if (!OWNER_FILE_PATTERN.test(name)) continue;
    const file = path.join(directory, name);
    try {
      if (now() - (await fsImpl.stat(file)).mtimeMs > OWNER_RETENTION_MS) await fsImpl.unlink(file);
    } catch {
      // Another process may prune the same file; owner files are advisory.
    }
  }
}

/**
 * Record the launcher's host and PID namespace for `uuid`. Best-effort: a
 * failure only means the stale check falls back to container and log evidence.
 *
 * @returns {Promise<boolean>} Whether the owner file was written
 */
export async function recordTaskOwnerNamespace(uuid, { folder = resolveStartCommandFolder(), fsImpl = fsp, now = () => Date.now(), owner = null } = {}) {
  if (!UUID_PATTERN.test(String(uuid || ''))) return false;
  const directory = path.join(folder, TASK_OWNER_DIRECTORY);
  try {
    const identity = owner || (await currentTaskOwner({ fsImpl }));
    await fsImpl.mkdir(directory, { recursive: true, mode: 0o700 });
    const file = ownerPath(folder, uuid);
    const temporary = `${file}.${process.pid}.tmp`;
    const body = { uuid, hostname: identity.hostname, pidNamespace: identity.pidNamespace || null, launcherPid: identity.pid, recordedAt: new Date(now()).toISOString() };
    await fsImpl.writeFile(temporary, `${JSON.stringify(body)}\n`, { mode: 0o600 });
    await fsImpl.rename(temporary, file);
    await pruneOwnerFiles(directory, { fsImpl, now });
    return true;
  } catch {
    return false;
  }
}

/** The owner recorded for `uuid`, or null when none was recorded or it is unreadable. */
export async function readTaskOwnerNamespace(uuid, { folder = resolveStartCommandFolder(), fsImpl = fsp } = {}) {
  if (!UUID_PATTERN.test(String(uuid || ''))) return null;
  try {
    const file = ownerPath(folder, uuid);
    const stat = await fsImpl.lstat(file);
    if (!stat.isFile() || stat.size > MAX_OWNER_BYTES) return null;
    const owner = JSON.parse(await fsImpl.readFile(file, 'utf8'));
    if (!owner || typeof owner !== 'object' || owner.uuid !== uuid || typeof owner.hostname !== 'string') return null;
    return owner;
  } catch {
    return null;
  }
}
