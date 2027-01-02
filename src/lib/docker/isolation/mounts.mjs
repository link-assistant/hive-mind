import { privateAttempt, privatePaths } from '../../../codex-state/private.mjs';
/** Tool auth/history mounts and host preparation for Docker isolation. */
import fs from 'node:fs';
import { prepareTaskDatabases, taskDatabaseDirectory } from '../../../codex-state/forks.mjs';
import os from 'node:os';
import path from 'node:path';
import { getRouterSuppressedCredentialPaths } from '../../router/isolation.mjs';
import { prepareToolDataMount, toolDataMount } from '../../agents/tools/runtime/data-mounts.mjs';
import { prepareStorageDirectory } from '../../runtime/storage-directory.mjs';
import { nativeAuthDockerProjection } from '../../agents/native/native-auth-docker.mjs';
import { resolveClaudeConfigDirectory } from '../../agents/claude/paths.mjs';
import { ensureClaudeAuthAuthority } from '../../agents/claude/auth/authority.mjs';
import { DOCKER_CONTAINER_HOME, pathExists, planDockerGitConfig } from './git-config.mjs';
import { codexStatePaths, prepareCodexOperatorAuth } from '../../../codex-state/shared.mjs';
import { CODEX_SESSION_DIRECTORIES } from '../../agents/codex/sessions.mjs';
import { prepareCodexRolloutAliases } from '../../agents/codex/task-scope.mjs';

export { DOCKER_CONTAINER_HOME, pathExists };
function normalizeTool(tool) {
  return String(tool || 'claude')
    .trim()
    .toLowerCase();
}
const historyUnavailable = tool => new Error(`Canonical ${{ codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity' }[tool]} history storage is unavailable; private fallback is prohibited.`);
// An unsafe selected Claude root is refused as unavailable history before the credential authority touches it.
function claudeHistoryRoot(env, homeDir) {
  const configuration = resolveClaudeConfigDirectory(env, homeDir);
  if (!path.isAbsolute(configuration) || path.normalize(configuration) !== configuration || /[\0\r\n,:]/u.test(configuration)) throw historyUnavailable('claude');
  return configuration;
}
export function toolMountSource(entry, tool, env, homeDir) {
  if (tool === 'codex') return path.join(env.CODEX_HOME || path.join(homeDir, '.codex'), path.basename(entry.relativePath));
  if (tool === 'antigravity' && env.ANTIGRAVITY_CLI_HOME) return path.join(env.ANTIGRAVITY_CLI_HOME, path.basename(entry.relativePath));
  if (tool !== 'claude' || entry.role !== 'sessions') return path.join(homeDir, entry.relativePath);
  return path.join(claudeHistoryRoot(env, homeDir), path.basename(entry.relativePath));
}
const nativeStorageSelectors = new Map([
  ['codex', ['CODEX_AUTH_HOME', 'CODEX_ROLLOUT_HOME', 'CODEX_SESSION_INDEX_HOME', 'CODEX_MESSAGE_HISTORY_HOME', 'CODEX_ROLLOUT_MAINTENANCE_HOME']],
  ['qwen', ['QWEN_AUTH_HOME']],
]);
function admitNativeStorageProjection(tool, env, useRouter) {
  if (!useRouter && nativeStorageSelectors.get(tool)?.some(name => env[name] !== undefined && !(tool === 'codex' && name === 'CODEX_AUTH_HOME'))) {
    // Unsupported selectors remain explicit, including an empty value.
    throw Object.assign(new Error(`Selected native ${tool} storage cannot be projected into Docker task mounts; refusing credential/history fallback.`), { code: 'ENOTSUP' });
  }
}

async function maybeAddMount(mounts, source, target, exists) {
  if (!source) return;
  if (!(await exists(source))) return;
  mounts.push({ source, target });
}
/**
 * Per-tool host paths that a Docker-isolated task receives (issue #2190).
 *
 * The table lists legacy credential files and shared history directories.
 * The launcher also projects canonical auth, SQLite, and audit directories
 * where supported. Application homes stay private to the task.
 *
 *   - a credential file mount shares its initial inode. Atomic replacement and
 *     scoped-home copies can still diverge (issue #3785); this list alone does
 *     not attest a canonical credential authority;
 *   - `projects/` and `sessions/` stay on the host for audit and discovery;
 *   - provider settings are copied into the private task config separately.
 *     Writable configuration, skills, plugins and MCP registrations are isolated.
 *
 * `kind: 'file'` entries are only mounted when the host file exists (Docker
 * would otherwise create a directory in its place); `kind: 'dir'` entries are
 * created on the host by {@link prepareDockerIsolationHostPaths}.
 */
export const DOCKER_ISOLATION_TOOL_MOUNTS = Object.freeze({
  antigravity: Object.freeze(['brain', 'conversations', 'presence'].map(directory => Object.freeze({ relativePath: path.join('.gemini', 'antigravity-cli', directory), kind: 'dir', role: 'sessions' }))),
  claude: Object.freeze([Object.freeze({ relativePath: path.join('.claude', '.credentials.json'), kind: 'file', role: 'auth' }), Object.freeze({ relativePath: path.join('.claude', 'projects'), kind: 'dir', role: 'sessions' }), Object.freeze({ relativePath: path.join('.claude', 'sessions'), kind: 'dir', role: 'sessions' })]),
  codex: Object.freeze(CODEX_SESSION_DIRECTORIES.map(name => Object.freeze({ relativePath: path.join('.codex', name), kind: 'dir', role: 'sessions' }))),
});

export function codexTaskStorage({ homeDir, sessionId, env = process.env }) {
  const source = codexStatePaths(homeDir);
  const target = codexStatePaths(DOCKER_CONTAINER_HOME);
  if (sessionId !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(sessionId)) throw historyUnavailable('codex');
  return {
    auth: { source: source.auth, target: target.auth },
    sqlite: { source: taskDatabaseDirectory(source.sqlite, sessionId, env), target: target.sqlite },
    audit: { source: env.HIVE_MIND_CODEX_SQLITE_MODE === 'changes' ? path.join(privatePaths(source.sqlite, sessionId).data, 'output') : path.join(source.audit, sessionId ?? ''), target: path.join(target.audit, sessionId ?? '') },
  };
}
/**
 * Is `relativePath` covered by one of the router-suppressed credential paths?
 * Suppression is by prefix so that `.claude` withholds `.claude/.credentials.json`
 * and `.claude/projects` alike. Codex session and audit mounts are shared
 * independently of provider authentication.
 */
function isSuppressedPath(relativePath, suppressed) {
  for (const prefix of suppressed) {
    if (relativePath === prefix || relativePath.startsWith(`${prefix}${path.sep}`)) return true;
  }
  return false;
}
/**
 * Build host auth mounts for a Docker-isolated task.
 *
 * Only GitHub tasks mount the gh configuration. Git
 * identity is supplied to every task too: it is tool-agnostic and `solve` aborts early with "Git
 * identity not configured" when `user.name`/`user.email` are absent, so a child
 * container that authenticates with gh but inherits no git identity still cannot
 * commit. See issue #1939. Tool credentials are deliberately scoped: Codex
 * sessions do not receive Claude files and Claude sessions do not receive Codex
 * files, and (issue #2190) only the entries in {@link DOCKER_ISOLATION_TOOL_MOUNTS}
 * are shared — the application directories themselves stay per container.
 *
 * Issue #2164 (EXPERIMENTAL): with `useRouter` the vendor credential mounts are
 * withheld entirely, so the task never holds the subscription — it reaches the
 * `hive-mind-router` sidecar with its own scoped token instead. Git identity is
 * still supplied because `solve` aborts without it
 * (issue #1939). The gh config is only withheld when `ghRouted` says gh has
 * somewhere else to go; otherwise the task would lose GitHub access entirely.
 */
export async function getDockerIsolationAuthMounts({ tool = 'claude', hosting = 'github', env = process.env, homeDir = os.homedir(), existsSync: exists = pathExists, useRouter = false, ghRouted = false, nativeAuthIdentity, gitConfig, sessionId, owner } = {}) {
  const mounts = [];
  const normalizedTool = normalizeTool(tool);
  const changes = normalizedTool === 'codex' && env.HIVE_MIND_CODEX_SQLITE_MODE === 'changes';
  admitNativeStorageProjection(normalizedTool, env, useRouter);
  if (normalizedTool === 'claude' && !useRouter) claudeHistoryRoot(env, homeDir);
  const nativeAuth = !useRouter && (await nativeAuthDockerProjection({ tool: normalizedTool, env, homeDir, expectedIdentity: nativeAuthIdentity }));
  const suppressed = useRouter ? getRouterSuppressedCredentialPaths({ tool: normalizedTool, ghRouted }) : [];
  if (hosting === 'github' && !isSuppressedPath(path.join('.config', 'gh'), suppressed)) {
    await maybeAddMount(mounts, env.GH_CONFIG_DIR || path.join(homeDir, '.config', 'gh'), path.join(DOCKER_CONTAINER_HOME, '.config', 'gh'), exists);
  }
  const { mount: gitMount } = gitConfig ?? (await planDockerGitConfig({ env, homeDir, exists }));
  if (gitMount) mounts.push(gitMount);
  for (const entry of DOCKER_ISOLATION_TOOL_MOUNTS[normalizedTool] || []) {
    if (isSuppressedPath(entry.relativePath, suppressed)) continue;
    if (nativeAuth && entry.role === 'auth') continue;
    const source = changes ? path.join(privatePaths(codexStatePaths(homeDir).sqlite, sessionId).data, path.basename(entry.relativePath)) : toolMountSource(entry, normalizedTool, env, homeDir);
    const target = path.join(DOCKER_CONTAINER_HOME, entry.relativePath);
    if (entry.kind === 'dir') {
      if (!(await exists(source))) throw historyUnavailable(normalizedTool);
      mounts.push({ source, target });
    } else {
      await maybeAddMount(mounts, source, target, exists);
    }
  }
  if (nativeAuth) mounts.push(...(nativeAuth.mounts || [nativeAuth.mount]));
  if (normalizedTool === 'codex') {
    if (changes && (!owner || !(await privateAttempt(codexStatePaths(homeDir).sqlite, sessionId, owner)))) throw historyUnavailable('codex');
    const { auth, sqlite, audit } = codexTaskStorage({ homeDir, sessionId, env });
    const requiredMounts = useRouter || nativeAuth ? [sqlite, audit] : [sqlite, audit, auth];
    if (useRouter) requiredMounts.push({ source: path.join(homeDir, '.codex', '.hive-mind-router-limits'), target: path.join(DOCKER_CONTAINER_HOME, '.codex', '.hive-mind-router-limits') });
    for (const mount of requiredMounts) {
      if (!(await exists(mount.source))) throw historyUnavailable('codex');
      mounts.push(mount);
    }
  }
  const dataMount = !useRouter && toolDataMount({ tool: normalizedTool, homeDir, env });
  if (dataMount) {
    if (!(await exists(dataMount.source))) throw new Error('Shared tool data storage is missing; private data fallback is prohibited.');
    mounts.push(dataMount);
  }
  return mounts;
}
// Never remove populated shared directories. A concurrent task may already use them.
export async function cleanupPreparedDockerHostPaths(created = [], fsImpl = fs) {
  let clean = true;
  for (const dir of [...created].reverse()) {
    try {
      await fsImpl.promises.rmdir(dir);
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) clean = false;
    }
  }
  return clean;
}

/**
 * Create the host-side session directories a Docker-isolated task mounts and
 * report a missing credential file, so a first run on a fresh host does not
 * silently launch a task with no `projects/` to write to or no credentials.
 *
 * Kept separate from {@link getDockerIsolationAuthMounts} because that function
 * is pure and is exercised in tests with paths that must not be created.
 *
 * @returns {Promise<{ created: string[], missingAuth: string[] }>}
 */
export async function prepareDockerIsolationHostPaths({ tool = 'claude', homeDir = os.homedir(), env = process.env, fsImpl = fs, useRouter = false, sessionId, owner, onStage, signal, databaseWorker } = {}) {
  const created = [];
  const missingAuth = [];
  const brokenAuth = [];
  let discardUnlaunchedFork;
  const normalizedTool = normalizeTool(tool);
  const changes = normalizedTool === 'codex' && env.HIVE_MIND_CODEX_SQLITE_MODE === 'changes';
  if (useRouter && normalizedTool !== 'codex') return { created, missingAuth };
  const probeLink = async target => {
    if (typeof fsImpl.promises.lstat !== 'function') return null;
    try {
      return await fsImpl.promises.lstat(target);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  };
  let stage = 'projection';
  const advance = next => {
    onStage?.(stage);
    stage = next;
  };
  try {
    admitNativeStorageProjection(normalizedTool, env, useRouter);
    // Issue #3785: move a conventional Claude credential file into the shared
    // authority so the task shares its refresh locks, not only its bytes.
    if (normalizedTool === 'claude') claudeHistoryRoot(env, homeDir);
    if (normalizedTool === 'claude') await ensureClaudeAuthAuthority({ env, homeDir, establish: true, io: fsImpl.promises });
    advance('native-auth');
    const nativeAuth = !useRouter && (await nativeAuthDockerProjection({ tool: normalizedTool, env, homeDir }));
    advance('tool-data');
    const data = await prepareToolDataMount({ tool: normalizedTool, homeDir, env, io: fsImpl.promises });
    if (data) {
      onStage?.(stage);
      return { ...data, missingAuth };
    }
    advance('history');
    for (const entry of DOCKER_ISOLATION_TOOL_MOUNTS[normalizedTool] || []) {
      if (nativeAuth && entry.role === 'auth') continue;
      if (changes) continue;
      const hostPath = toolMountSource(entry, normalizedTool, env, homeDir);
      if (entry.kind === 'dir') {
        try {
          const directory = await prepareStorageDirectory(hostPath, { io: fsImpl.promises });
          if (directory.created) created.push(hostPath);
        } catch (cause) {
          throw Object.assign(historyUnavailable(normalizedTool), { cause });
        }
      } else if (entry.role === 'auth' && !(await pathExists(hostPath, fsImpl.promises))) {
        if ((await probeLink(hostPath))?.isSymbolicLink()) brokenAuth.push(hostPath);
        missingAuth.push(hostPath);
      }
    }
    if (normalizedTool === 'codex') {
      advance('codex-state');
      const { auth, audit } = codexTaskStorage({ homeDir, sessionId, env });
      const { sqlite } = codexStatePaths(homeDir);
      if (useRouter) await prepareStorageDirectory(path.join(homeDir, '.codex', '.hive-mind-router-limits'), { io: fsImpl.promises });
      for (const mount of changes ? [{ source: sqlite }] : [{ source: sqlite }, audit]) {
        try {
          const directory = await prepareStorageDirectory(mount.source, { io: fsImpl.promises });
          if (directory.created) created.push(mount.source);
        } catch (cause) {
          throw Object.assign(historyUnavailable('codex'), { cause });
        }
      }
      const codexHome = env.CODEX_HOME || path.join(homeDir, '.codex');
      if (!useRouter && !nativeAuth) {
        const legacyAuthPath = path.join(codexHome, 'auth.json');
        const legacyLstat = await probeLink(legacyAuthPath);
        const legacyTargetExists = legacyLstat ? await pathExists(legacyAuthPath, fsImpl.promises) : true;
        if (legacyLstat?.isSymbolicLink() && !legacyTargetExists) brokenAuth.push(legacyAuthPath);
        advance('operator-auth');
        await prepareCodexOperatorAuth(codexHome, auth.source);
        const targetAuthPath = path.join(auth.source, 'auth.json');
        const targetLstat = await probeLink(targetAuthPath);
        if (!(await pathExists(targetAuthPath, fsImpl.promises))) {
          if (targetLstat?.isSymbolicLink()) brokenAuth.push(targetAuthPath);
          missingAuth.push(targetAuthPath);
        }
      }
      advance('rollout-aliases');
      if (!changes) await prepareCodexRolloutAliases(homeDir, codexHome);
      advance('sqlite-fork');
      const work = await prepareTaskDatabases({ sqlite, sessionId, env, owner, signal, worker: databaseWorker });
      if (work !== sqlite) discardUnlaunchedFork = () => fsImpl.promises.rm(path.dirname(work), { recursive: true, force: true });
    }
    onStage?.(stage);
    return { created, missingAuth, ...(discardUnlaunchedFork ? { discardUnlaunchedFork } : {}), ...(brokenAuth.length ? { brokenAuth } : {}), ...(nativeAuth ? { nativeAuthIdentity: nativeAuth.identity } : {}) };
  } catch (error) {
    onStage?.(stage);
    const cleaned = await cleanupPreparedDockerHostPaths(created, fsImpl);
    if (error instanceof Error) {
      error.preparationStage = stage;
      if (!cleaned) error.cleanupFailed = true;
    }
    throw error;
  }
}
