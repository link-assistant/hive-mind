/** Disposable Codex configuration and discovery roots, separate from shared state. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { CODEX_SESSION_DIRECTORIES } from './codex-sessions.lib.mjs';

// Stock Codex writes an absolute rollout_path into the shared SQLite index.
// Each Docker task gets a private home at this path, while the parent and
// router expose the session directories there without the task's config.
export const dockerCodexExecutionHome = home => path.join(home, '.codex', '.hive-mind-execution');

export async function prepareCodexRolloutAliases(home, baseCodexHome) {
  const executionHome = dockerCodexExecutionHome(home);
  await prepareNamespace(executionHome);
  for (const name of CODEX_SESSION_DIRECTORIES) {
    const alias = path.join(executionHome, name);
    const target = path.join(baseCodexHome, name);
    await fs.symlink(target, alias, 'dir').catch(async error => {
      if (error.code !== 'EEXIST') throw unsafeNamespace();
      const current = await fs.readlink(alias).catch(() => null);
      if (current === target) return;
      if (current && path.resolve(executionHome, current) === path.resolve(target)) return;
      throw unsafeNamespace();
    });
  }
}

const sanitizePathSegment = value =>
  String(value || '')
    .replace(/[^a-zA-Z0-9._-]/gu, '_')
    .replace(/^\.+$/u, '_');

// Historical location used only when recovering rollouts from old containers.
export function buildCodexCapabilityStatePath({ baseCodexHome, owner, repo }) {
  return path.join(baseCodexHome, 'hive-mind', 'repositories', sanitizePathSegment(owner), sanitizePathSegment(repo));
}

// This is an allocation namespace, never a reusable CODEX_HOME.
export function buildCodexTaskScopeNamespace({ baseCodexHome, owner, repo }) {
  return path.join(path.dirname(baseCodexHome), '.hive-mind', 'codex-tasks', sanitizePathSegment(owner), sanitizePathSegment(repo));
}

const unsafeNamespace = () => new Error('Cannot establish a Codex task scope through unsafe directories.');

async function prepareNamespace(namespace) {
  if (!path.isAbsolute(namespace) || path.normalize(namespace) !== namespace) throw unsafeNamespace();
  let current = path.parse(namespace).root;
  for (const segment of namespace.slice(current.length).split(path.sep)) {
    current = path.join(current, segment);
    let stat = await fs.lstat(current).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) {
      await fs.mkdir(current, { mode: 0o700 }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
      stat = await fs.lstat(current);
    }
    if (!stat.isDirectory()) throw unsafeNamespace();
  }
}

export function createCodexTaskScopeAllocator({ executionHome } = {}) {
  const scopes = [];
  return {
    createScope: async options => {
      const namespace = executionHome ? path.dirname(executionHome) : buildCodexTaskScopeNamespace(options);
      await prepareNamespace(namespace);
      const codexHome = executionHome ?? (await fs.mkdtemp(path.join(namespace, 'run-')));
      if (executionHome) {
        await fs.mkdir(codexHome, { mode: 0o700 }).catch(async error => {
          if (error.code !== 'EEXIST') throw error;
          const previous = await fs.lstat(codexHome);
          if (!previous.isDirectory() || previous.uid !== process.getuid() || (previous.mode & 0o777) !== 0o700) throw unsafeNamespace();
          // Never run with stale configuration or unlink anything we didn't allocate.
          // Shared rollouts and audit files live outside this private directory.
          for (const name of CODEX_SESSION_DIRECTORIES) {
            const target = await fs.readlink(path.join(codexHome, name)).catch(err => {
              if (err.code === 'ENOENT') return null;
              throw unsafeNamespace();
            });
            if (target && path.resolve(codexHome, target) !== path.join(options.baseCodexHome, name)) throw unsafeNamespace();
          }
          const interrupted = await fs.mkdtemp(path.join(namespace, '.interrupted-'));
          await fs.rename(codexHome, path.join(interrupted, 'scope'));
          await fs.mkdir(codexHome, { mode: 0o700 });
        });
      }
      scopes.push({ codexHome, identity: await fs.lstat(codexHome) });
      return codexHome;
    },
    dispose: async ({ preserveAudit = false } = {}) => {
      for (const { codexHome, identity } of scopes) {
        const current = await fs.lstat(codexHome).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (!current) continue;
        if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) throw new Error('Refusing to remove a replaced Codex task scope.');
        if (preserveAudit && !executionHome) {
          // A local stock thread may still refer to this absolute path.
          for (const entry of await fs.readdir(codexHome, { withFileTypes: true })) {
            if (entry.isSymbolicLink() && [...CODEX_SESSION_DIRECTORIES, 'log', 'generated_images', 'artifacts', 'history.jsonl', 'session_index.jsonl'].includes(entry.name)) continue;
            await fs.rm(path.join(codexHome, entry.name), { recursive: true, force: true });
          }
        } else {
          // fs.rm removes session links themselves, never their shared targets.
          await fs.rm(codexHome, { recursive: true, force: true });
        }
      }
      scopes.length = 0;
    },
  };
}
