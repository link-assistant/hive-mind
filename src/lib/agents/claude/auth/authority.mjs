/**
 * Default shared Claude credential authority (issue #3785, 2026-11-01 review).
 *
 * Native Claude 2.1.316 serializes OAuth refresh with two locks that live next
 * to the credential file, not inside it:
 *
 *   - `<credentialDir>/.oauth_refresh.lock` (proper-lockfile, 60 s stale), and
 *   - the legacy `${realpath(credentialDir)}.lock` sibling directory.
 *
 * It also opens `.credentials.json` with `O_NOFOLLOW`, so a symlink cannot
 * redirect it. A file-only bind of `~/.claude/.credentials.json` therefore
 * shares the token bytes but not the refresh locks: two containers refresh
 * the same single-use refresh token concurrently, one wins, the other gets
 * `invalid_grant`, clears the tokens on disk and every peer is logged out.
 *
 * The default authority moves the credential file into a dedicated directory
 * inside the already host-backed configuration home
 * (`<config>/.hive-mind-auth/claude`) and selects it with Claude's own
 * `CLAUDE_SECURESTORAGE_CONFIG_DIR`. Docker tasks receive the *parent*
 * (`<config>/.hive-mind-auth`), so the credential file, the in-directory lock
 * and the legacy sibling lock are the same host objects in the root container
 * and in every task. Configuration, plugins and capabilities stay private.
 *
 * `HIVE_MIND_CLAUDE_AUTH_AUTHORITY=conventional` is the explicit opt-out: the
 * legacy file-only projection is kept and does not share refresh locks.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual, TextDecoder } from 'node:util';
import { resolveClaudeConfigDirectory, resolveClaudeCredentialDirectory } from '../paths.mjs';

export const CLAUDE_AUTH_AUTHORITY_MODE = 'HIVE_MIND_CLAUDE_AUTH_AUTHORITY';
export const CLAUDE_AUTHORITY_PARENT_NAME = '.hive-mind-auth';
export const CLAUDE_AUTHORITY_NAME = 'claude';
export const CLAUDE_SUPERSEDED_NAME = '.hive-mind-auth-superseded';
const CREDENTIALS = '.credentials.json';
const REFRESH_LOCK = '.oauth_refresh.lock';
// Same staleness proper-lockfile uses inside the native CLI.
const LOCK_STALE_MS = 60_000;
const SELECTOR = 'CLAUDE_SECURESTORAGE_CONFIG_DIR';

export class ClaudeAuthAuthorityError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ClaudeAuthAuthorityError';
    this.code = code;
  }
}

const modeOf = env => {
  const value = env[CLAUDE_AUTH_AUTHORITY_MODE];
  if (value === undefined || value === '' || value === 'shared') return 'shared';
  if (value === 'conventional') return 'conventional';
  throw new ClaudeAuthAuthorityError(`${CLAUDE_AUTH_AUTHORITY_MODE} must be "shared" or "conventional".`, 'invalid-mode');
};

export const claudeAuthorityOptedOut = (env = process.env) => modeOf(env) === 'conventional';

/** `<config>/.hive-mind-auth` — the directory Docker tasks receive. */
export const defaultClaudeAuthorityParent = (env = process.env, homeDir = os.homedir()) => path.join(resolveClaudeConfigDirectory(env, homeDir), CLAUDE_AUTHORITY_PARENT_NAME);
/** `<config>/.hive-mind-auth/claude` — the selected native credential directory. */
export const defaultClaudeAuthorityHome = (env = process.env, homeDir = os.homedir()) => path.join(defaultClaudeAuthorityParent(env, homeDir), CLAUDE_AUTHORITY_NAME);
/** The reserved nested authority is the only credential root allowed inside a configuration home. */
export const isReservedClaudeAuthority = (root, configurationHome) => typeof root === 'string' && typeof configurationHome === 'string' && root === path.join(configurationHome, CLAUDE_AUTHORITY_PARENT_NAME, CLAUDE_AUTHORITY_NAME);

const statOrNull = async (target, io) => {
  try {
    return await io.lstat(target);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

const ownedPrivateDirectory = async (target, io, { create, tighten = true }) => {
  let info = await statOrNull(target, io);
  if (!info && create) {
    await io.mkdir(target, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    info = await statOrNull(target, io);
  }
  if (!info) return false;
  if (!info.isDirectory() || info.isSymbolicLink() || (typeof process.getuid === 'function' && info.uid !== process.getuid())) throw new ClaudeAuthAuthorityError(`Claude credential authority directory ${target} is not a private directory owned by this user.`, 'unsafe-directory');
  if (tighten && (info.mode & 0o077) !== 0) await io.chmod(target, 0o700);
  return true;
};

const sameEntry = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
const unchanged = (a, b) => sameEntry(a, b) && a.ctimeMs === b.ctimeMs && a.size === b.size;
const unsafeFile = () => new ClaudeAuthAuthorityError('Claude credential storage is unsafe or changed during migration. Check the file and retry.', 'unsafe-file');

// Conventional files may still need permissions tightened before migration.
// Validate the held file even when the directory entry looked safe.
async function readCredentialBytes(target, info, io, tighten) {
  if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024 || (typeof process.getuid === 'function' && info.uid !== process.getuid())) throw unsafeFile();
  const handle = await io.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!unchanged(info, await handle.stat())) throw unsafeFile();
    const raw = Buffer.alloc(info.size);
    for (let offset = 0; offset < raw.length;) {
      const { bytesRead } = await handle.read(raw, offset, raw.length - offset, offset);
      if (!bytesRead) throw unsafeFile();
      offset += bytesRead;
    }
    if (!unchanged(info, await handle.stat()) || !unchanged(info, await statOrNull(target, io))) throw unsafeFile();
    if (tighten && (info.mode & 0o077) !== 0) await handle.chmod(0o600);
    return { raw, info: await handle.stat() };
  } finally {
    await handle.close();
  }
}

const credentialFile = async (target, io, tighten = false) => {
  const before = await statOrNull(target, io);
  if (!before) return null;
  const { raw, info } = await readCredentialBytes(target, before, io, tighten);
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw));
  } catch {
    parsed = null;
  }
  const oauth = parsed?.claudeAiOauth;
  return { path: target, info, raw, parsed, usable: Boolean(oauth && typeof oauth === 'object' && (typeof oauth.refreshToken === 'string' ? oauth.refreshToken : oauth.accessToken)) };
};

// Migration needs the raw record even when parsing failed. The limits reader
// must distinguish that case from a missing file without quoting its contents.
export const readClaudeCredentialRecord = async target => {
  const record = await credentialFile(target, fs);
  if (record && (!record.parsed || typeof record.parsed !== 'object' || Array.isArray(record.parsed))) throw new SyntaxError('Invalid Claude credential record');
  return record?.parsed ?? null;
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Never recurse through a lock path. Another refresher can take a stale
// lock or update its heartbeat between the first check and cleanup.
async function removeLock(lock, held, io) {
  const current = await statOrNull(lock, io);
  if (!held?.isDirectory() || !unchanged(held, current) || (typeof process.getuid === 'function' && held.uid !== process.getuid())) throw new ClaudeAuthAuthorityError('Claude refresh lock changed. Recheck credentials before retrying.', 'lock-changed');
  await io.rmdir(lock);
}

/** mkdir-based lock compatible with the native CLI's proper-lockfile refresh lock. */
async function acquireRefreshLock(directory, io, { attempts, delayMs, now }) {
  const lock = path.join(directory, REFRESH_LOCK);
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await io.mkdir(lock, { mode: 0o700 });
      const held = await io.lstat(lock);
      return () => removeLock(lock, held, io);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const held = await statOrNull(lock, io);
      if (held && now() - held.mtimeMs > LOCK_STALE_MS) {
        await removeLock(lock, held, io);
        continue;
      }
      if (attempt + 1 < attempts) await sleep(delayMs);
    }
  }
  throw new ClaudeAuthAuthorityError(`Claude OAuth refresh is in progress (${lock}); retry when it finishes.`, 'refresh-busy');
}

async function supersede(file, configurationHome, label, io, now) {
  const directory = path.join(configurationHome, CLAUDE_SUPERSEDED_NAME);
  await ownedPrivateDirectory(directory, io, { create: true });
  const target = path.join(directory, `claude-${label}-${new Date(now()).toISOString().replace(/[:.]/gu, '-')}-${randomUUID()}.json`);
  await rename(io, file, target);
  return target;
}

const rename = async (io, file, target) => {
  if (!unchanged(file.info, await statOrNull(file.path, io)) || (await statOrNull(target, io))) throw unsafeFile();
  let failure;
  try {
    await io.rename(file.path, target);
  } catch (error) {
    if (error.code === 'EXDEV') throw new ClaudeAuthAuthorityError('Claude credentials cannot move into the shared authority across filesystems; keep the credential directory and the configuration home on one host-backed volume.', 'cross-device');
    failure = error;
  }
  const moved = await credentialFile(target, io);
  if (!sameEntry(file.info, moved?.info) || !file.raw.equals(moved.raw) || (await statOrNull(file.path, io))) throw failure ?? unsafeFile();
  if (failure) console.warn('Claude credential move reported an error. Verified the original file at its destination.');
};

/**
 * Reconcile the conventional credential file with the default authority.
 * Runs under both native refresh locks so no refresh observes a half-move.
 * Returns which action was taken; never picks an obsolete copy silently.
 */
async function reconcile({ configurationHome, home, io, now, lockAttempts, lockDelayMs }) {
  const legacyPath = path.join(configurationHome, CREDENTIALS);
  const canonicalPath = path.join(home, CREDENTIALS);
  const parent = path.dirname(home);
  await ownedPrivateDirectory(parent, io, { create: true });
  await ownedPrivateDirectory(home, io, { create: true });
  const releaseLegacy = await acquireRefreshLock(configurationHome, io, { attempts: lockAttempts, delayMs: lockDelayMs, now });
  try {
    const releaseCanonical = await acquireRefreshLock(home, io, { attempts: lockAttempts, delayMs: lockDelayMs, now });
    try {
      const legacy = await credentialFile(legacyPath, io, true);
      const canonical = await credentialFile(canonicalPath, io);
      if (!legacy) return { action: canonical ? 'kept' : 'empty' };
      if (!canonical) {
        await rename(io, legacy, canonicalPath);
        return { action: 'migrated' };
      }
      if (legacy.raw.equals(canonical.raw) || (legacy.parsed && isDeepStrictEqual(legacy.parsed, canonical.parsed))) {
        if (!unchanged(legacy.info, await statOrNull(legacyPath, io)) || !unchanged(canonical.info, await statOrNull(canonicalPath, io))) throw unsafeFile();
        await io.unlink(legacyPath);
        if ((await statOrNull(legacyPath, io)) || !unchanged(canonical.info, await statOrNull(canonicalPath, io))) throw unsafeFile();
        return { action: 'deduplicated' };
      }
      if (!legacy.usable) return { action: 'kept', superseded: await supersede(legacy, configurationHome, 'conventional', io, now) };
      if (!canonical.usable || legacy.info.mtimeMs > canonical.info.mtimeMs) {
        // A newer login written to the conventional path (e.g. `claude /login`
        // in the root shell without the selector) replaces the older authority.
        const superseded = await supersede(canonical, configurationHome, 'authority', io, now);
        await rename(io, legacy, canonicalPath);
        return { action: 'adopted-newer-login', superseded };
      }
      throw new ClaudeAuthAuthorityError(`Conflicting Claude credentials: ${legacyPath} differs from the newer shared authority ${canonicalPath}. Move the obsolete file away (or log in again) so only one authority remains.`, 'conflict');
    } finally {
      await releaseCanonical();
    }
  } finally {
    await releaseLegacy();
  }
}

/**
 * Select the shared Claude authority for this process and its children.
 *
 * - `establish: true` (Docker task preparation) migrates a conventional
 *   credential file into the authority;
 * - `establish: false` (direct runs, /limits) only adopts an authority that
 *   already exists, after reconciling a newer conventional login into it.
 *
 * The selector is written to `env` (and to `process.env` when `env` is it).
 * Custom selectors and the `conventional` opt-out are left untouched.
 */
export async function ensureClaudeAuthAuthority({ env = process.env, homeDir = os.homedir(), establish = false, io = fs, now = Date.now, lockAttempts = 20, lockDelayMs = 250, verbose = false } = {}) {
  if (modeOf(env) === 'conventional') return { mode: 'conventional', reason: 'opt-out' };
  if (env.HIVE_MIND_CLAUDE_AUTH_IDENTITY !== undefined) return { mode: 'admitted' };
  const configurationHome = resolveClaudeConfigDirectory(env, homeDir);
  const home = defaultClaudeAuthorityHome(env, homeDir);
  if (env[SELECTOR] !== undefined && env[SELECTOR] !== home) return { mode: 'custom' };
  if (!path.isAbsolute(configurationHome) || path.normalize(configurationHome) !== configurationHome) throw new ClaudeAuthAuthorityError('Claude configuration home must be an absolute normalized path for the shared authority.', 'unsafe-directory');
  const existing = await credentialFile(path.join(home, CREDENTIALS), io);
  const legacy = await statOrNull(path.join(configurationHome, CREDENTIALS), io);
  if (!existing && !legacy) {
    if (env[SELECTOR] === home) return { mode: 'shared', home, action: 'empty' };
    return { mode: 'conventional', reason: 'no-credentials' };
  }
  if (!existing && !establish && env[SELECTOR] !== home) return { mode: 'conventional', reason: 'not-established' };
  // Only a recognizable native OAuth record is moved; anything else stays where
  // the operator put it and keeps the conventional projection.
  if (!existing && !(await credentialFile(path.join(configurationHome, CREDENTIALS), io))?.parsed?.claudeAiOauth) return { mode: 'conventional', reason: 'unrecognized-credentials' };
  if (!(await ownedPrivateDirectory(configurationHome, io, { create: false, tighten: false }))) return { mode: 'conventional', reason: 'no-configuration-home' };
  const result = legacy ? await reconcile({ configurationHome, home, io, now, lockAttempts, lockDelayMs }) : { action: 'kept' };
  env[SELECTOR] = home;
  if (verbose) console.log(`[VERBOSE] claude-auth-authority: ${result.action}${result.superseded ? ' (superseded copy preserved privately)' : ''}`);
  return { mode: 'shared', home, ...result };
}

/** Credential directory /limits should read, following an adopted authority. */
export async function resolveClaudeAuthorityCredentialsPath({ env = process.env, homeDir = os.homedir(), io = fs } = {}) {
  try {
    await ensureClaudeAuthAuthority({ env, homeDir, establish: false, io, lockAttempts: 1 });
  } catch (error) {
    // A conflict or busy refresh permits only the established authority.
    // Never use the conventional file on a failed or ambiguous selection.
    if (!['conflict', 'refresh-busy'].includes(error.code)) throw error;
    const authority = path.join(defaultClaudeAuthorityHome(env, homeDir), CREDENTIALS);
    if (!(await credentialFile(authority, io))) throw error;
    return authority;
  }
  return path.join(resolveClaudeCredentialDirectory(env, homeDir), CREDENTIALS);
}

export const unavailableClaudeStorage = error => ({
  success: false,
  failureKind: 'storage',
  cause: error instanceof ClaudeAuthAuthorityError ? error.code : ['EACCES', 'EPERM'].includes(error.code) ? 'denied' : 'unavailable',
  error: 'Claude credential storage unavailable. Check the selected authority and retry.',
});
