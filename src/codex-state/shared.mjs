import { operatorEntry } from '../lib/agents/codex/operator-storage.mjs';
import { performance } from 'node:perf_hooks';
/** Stock Codex shares storage by directory, while each task owns its configuration. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';
import { withSharedAuthRefreshLock } from '../lib/auth/shared-auth-refresh-lock.mjs';

export const CODEX_AUTH_FILES = ['auth.json', 'auth.lock'];
const routerAuthSuffixes = ['router-transaction.lock', 'router-rollback', 'router-commit'];
const allowedAuthEntry = name => [...CODEX_AUTH_FILES, 'auth.json.lock', 'limit-waiters.json', 'limit-waiters.lock', ...routerAuthSuffixes.map(suffix => `auth.json.${suffix}`)].includes(name) || /^\.auth-[a-zA-Z0-9]+$/u.test(name) || /^\.auth\.json(?:\.router-(?:rollback|commit))?\.\d+\.[a-f0-9-]+\.tmp$/u.test(name);
const authError = () => Object.assign(new Error('Shared Codex authentication has an unexpected file, link, or permission. Check the persisted .codex/.hive-mind-auth directory.'), { code: 'UNSAFE_STORAGE' });
const inspect = file =>
  fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });

export const codexStatePaths = home => ({
  auth: path.join(home, '.codex', '.hive-mind-auth'),
  sqlite: path.join(home, '.codex', '.hive-mind-sqlite'),
  audit: path.join(home, '.codex', '.hive-mind-audit'),
});

export const isRoutedCodex = env => env.HIVE_MIND_USE_ROUTER === '1' && Boolean(env.HIVE_MIND_ROUTER_TOKEN);

const safeFile = info => info?.isFile() && info.nlink === 1 && info.uid === process.getuid() && (info.mode & 0o077) === 0;
async function checkAuthority(directory) {
  const info = await inspect(directory);
  if (!info?.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) throw authError();
  for (const name of await fs.readdir(directory)) {
    if (!allowedAuthEntry(name)) throw authError();
    const entry = await inspect(path.join(directory, name));
    // Stock Codex can atomically replace or remove a scratch file during inspection.
    if (entry && !safeFile(entry)) throw authError();
  }
}

const isLegacyCodexAuthSymlink = (home, rawLinkTarget, name) => {
  const resolved = path.resolve(home, rawLinkTarget);
  return resolved.endsWith(`${path.sep}.hive-mind${path.sep}codex-auth${path.sep}${name}`);
};

const symlinkTargetFor = (home, target) => {
  const normalizedHome = path.resolve(home);
  const normalizedTarget = path.resolve(target);
  return normalizedTarget.startsWith(`${normalizedHome}${path.sep}`) ? path.relative(normalizedHome, normalizedTarget) : normalizedTarget;
};

async function linkAuthFile(home, directory, name, verifyOnly = false) {
  const link = path.join(home, name);
  const target = path.join(directory, name);
  const resolvedTarget = path.resolve(target);
  const desiredLink = symlinkTargetFor(home, target);
  const existing = await inspect(link);
  if (existing?.isSymbolicLink()) {
    const rawTarget = await fs.readlink(link);
    if (path.resolve(home, rawTarget) === resolvedTarget) return;
    if (!verifyOnly && isLegacyCodexAuthSymlink(home, rawTarget, name)) {
      await fs.unlink(link);
    } else {
      throw authError();
    }
  } else if (existing || verifyOnly) {
    throw authError();
  }
  await fs.symlink(desiredLink, link).catch(async error => {
    if (error.code !== 'EEXIST' || path.resolve(home, await fs.readlink(link)) !== resolvedTarget) throw authError();
  });
}

export async function linkCodexTaskAuth(home, directory, { verifyOnly = false } = {}) {
  await checkAuthority(directory);
  for (const name of CODEX_AUTH_FILES) await linkAuthFile(home, directory, name, verifyOnly);
}

export async function prepareCodexOperatorAuth(home, directory) {
  await prepareStorageDirectory(home);
  const auth = path.join(home, 'auth.json');
  if ((await inspect(auth))?.isFile() && process.platform === 'linux') {
    const escaped = auth.replace(/[\t\n \\]/gu, char => `\\${char.charCodeAt(0).toString(8).padStart(3, '0')}`);
    const mounts = (await fs.readFile('/proc/self/mountinfo', 'utf8')).split('\n');
    if (mounts.some(line => line.split(' ', 6)[4] === escaped)) throw Object.assign(new Error('Codex auth.json is mounted as a file. Persist the Codex home and shared auth directories to migrate atomic authentication.'), { code: 'ENOTSUP' });
  }
  await prepareStorageDirectory(directory);
  // Serialize the initial import and account replacement with stock writers:
  // refreshes hold `auth.lock`, and every stock save or delete also holds the
  // resolved file's `auth.json.lock` (codex-rs/login/src/auth/storage_commit.rs).
  // Take them in the stock order so `codex login` cannot interleave with us.
  await withSharedAuthRefreshLock({ directory, lockName: 'auth.lock' }, ({ assertCurrent: refreshCurrent }) =>
    withSharedAuthRefreshLock({ directory, lockName: 'auth.json.lock' }, async ({ assertCurrent: commitCurrent }) => {
      const assertCurrent = async () => {
        await refreshCurrent();
        await commitCurrent();
      };
      await checkAuthority(directory);
      const target = path.join(directory, 'auth.json');
      const { current, linked, rawTarget } = await operatorEntry(auth, target);
      if (current?.isSymbolicLink() && !linked && !isLegacyCodexAuthSymlink(home, rawTarget, 'auth.json')) throw authError();
      // A missing or replaced operator link invalidates the old authority.
      // Never reconstruct the link from a surviving task mount after logout.
      if (!linked && (await inspect(target))) {
        await assertCurrent();
        await fs.unlink(target);
      }
      let legacySourcePath = null;
      if (current?.isSymbolicLink()) {
        if (isLegacyCodexAuthSymlink(home, rawTarget, 'auth.json') && !(await inspect(target))) {
          const candidate = path.resolve(home, rawTarget);
          if ((await inspect(candidate))?.isFile()) legacySourcePath = candidate;
        }
      }
      // A regular file is an operator login, including a login following stock
      // logout (which currently removes the operator's link).
      const importSource = current?.isFile() ? auth : legacySourcePath;
      if (importSource) {
        const sourceInfo = current?.isFile() ? current : await inspect(importSource);
        if (!sourceInfo?.isFile() || sourceInfo.nlink !== 1 || sourceInfo.uid !== process.getuid() || (sourceInfo.mode & 0o022) !== 0) throw authError();
        const stage = path.join(directory, `.auth-${randomUUID().replaceAll('-', '')}`);
        const stagedLink = path.join(home, `.hive-auth-${randomUUID()}`);
        const input = await fs.open(importSource, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const original = await input.stat();
          if (!original.isFile() || original.size > 1024 * 1024) throw authError();
          const data = Buffer.alloc(original.size + 1);
          const { bytesRead } = await input.read(data);
          const visible = await fs.lstat(importSource);
          if (bytesRead !== original.size || original.ino !== visible.ino || original.dev !== visible.dev || original.ctimeMs !== visible.ctimeMs) throw authError();
          await fs.symlink(symlinkTargetFor(home, target), stagedLink);
          const output = await fs.open(stage, 'wx', 0o600);
          try {
            await output.writeFile(data.subarray(0, bytesRead));
            await output.sync();
          } finally {
            await output.close();
          }
          await assertCurrent();
          await fs.rename(stage, target);
          await fs.rename(stagedLink, auth);
        } finally {
          await input.close();
          await fs.rm(stage, { force: true });
          await fs.rm(stagedLink, { force: true });
        }
      } else if (current?.isSymbolicLink() && !(await inspect(target))) {
        if (path.resolve(home, rawTarget) !== target && !isLegacyCodexAuthSymlink(home, rawTarget, 'auth.json')) throw authError();
        // An unauthenticated operator can use an API key or log in later.
        // Leave the native path absent until there is an auth file to share.
        await fs.unlink(auth);
      }
      const localLock = path.join(home, 'auth.lock');
      const previousLock = await inspect(localLock);
      if (previousLock?.isFile()) {
        if (previousLock.uid !== process.getuid() || previousLock.nlink !== 1) throw authError();
        const stagedLock = path.join(home, `.hive-auth-${randomUUID()}`);
        await fs.symlink(symlinkTargetFor(home, path.join(directory, 'auth.lock')), stagedLock);
        try {
          await fs.rename(stagedLock, localLock);
        } finally {
          await fs.rm(stagedLock, { force: true });
        }
      }
      await linkAuthFile(home, directory, 'auth.lock');
    })
  );
}

// Keep human history and generated files live outside the disposable scope.
// Codex opens history/index for append and creates generated files under these directories.
export async function linkCodexTaskAudit(codexHome, auditRoot) {
  await prepareStorageDirectory(auditRoot);
  const audit = await fs.mkdtemp(path.join(auditRoot, 'run-'));
  for (const name of ['log', 'generated_images', 'artifacts']) {
    const target = path.join(audit, name);
    await fs.mkdir(target, { mode: 0o700 });
    await fs.symlink(target, path.join(codexHome, name), 'dir');
  }
  for (const name of ['history.jsonl', 'session_index.jsonl']) {
    const target = path.join(audit, name);
    await fs.writeFile(target, '', { flag: 'wx', mode: 0o600 });
    await fs.symlink(target, path.join(codexHome, name));
  }
  return audit;
}

// Only the operator's process can observe removal of the outer symlink. Tasks
// see the canonical directory alone and must never infer logout from HOME.
export async function reconcileOperatorAuth({ env = process.env, home = homedir(), initialize = false } = {}) {
  if (env.HIVE_MIND_PARENT_SESSION_ID || env.CODEX_AUTH_HOME || isRoutedCodex(env)) return;
  const directory = codexStatePaths(home).auth;
  const codexHome = env.HIVE_MIND_PARENT_CODEX_HOME || env.CODEX_HOME || path.join(home, '.codex');
  if (!initialize && !(await inspect(directory))) return;
  const link = path.join(codexHome, 'auth.json');
  const target = path.join(directory, 'auth.json');
  const { current, linked } = await operatorEntry(link, target);
  if (linked && (await inspect(target))) return;
  if (!current && !(await inspect(target)) && !initialize) return;
  await prepareCodexOperatorAuth(codexHome, directory);
}

export function watchOperatorAuth(signal) {
  const env = process.env;
  if (env.HIVE_MIND_PARENT_SESSION_ID || env.CODEX_AUTH_HOME || isRoutedCodex(env)) return;
  let probe;
  let probing = false;
  let probeFailed = false;
  async function checkDaemon() {
    if (probing || signal.aborted) return;
    probing = true;
    try {
      probe ??= (await import('./daemon.mjs')).daemonProbe(env.HIVE_MIND_PARENT_CODEX_HOME || env.CODEX_HOME || path.join(homedir(), '.codex'));
      if (!signal.aborted) await probe();
      probeFailed = false;
    } catch {
      if (!probeFailed) console.warn('[codex] Daemon diagnostics could not run. Retrying independently of login reconciliation.');
      probeFailed = true;
    } finally {
      probing = false;
    }
  }
  let busy = false;
  let warned = false;
  const tick = async () => {
    if (busy || signal.aborted) return;
    busy = true;
    const start = performance.now();
    try {
      await reconcileOperatorAuth();
      // Daemon diagnostics must never delay logout reconciliation.
      void checkDaemon();
      if (warned) console.info('[codex] Operator authentication reconciliation recovered');
      warned = false;
    } catch (error) {
      const code = /^E[A-Z]{2,15}$/.test(error.code) ? error.code : 'unavailable';
      if (!warned) console.warn(`[codex] Operator authentication change could not be reconciled. stage=reconcile code=${code} durationMs=${Math.round(performance.now() - start)}`);
      warned = true;
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, 2000);
  timer.unref();
  signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  void tick();
}
