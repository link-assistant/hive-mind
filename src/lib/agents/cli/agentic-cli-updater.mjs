/**
 * Idle-only refresh of agentic and operational CLIs (issues #2146 and #2264).
 *
 * The maintainer's review closed with:
 *
 *   "Do same auto update for claude, codex, agent and other agentic CLIs (when
 *    no tasks are active and new version is available) or support update inside
 *    each separate task's docker."
 *
 * This module implements the first option: while the host has no active task,
 * compare each CLI's installed version against the registry and reinstall only
 * the ones that moved. Issue #2264 extends the same safe idle window to the
 * operational utilities baked into the image. Build-time `@latest` cannot keep
 * a long-lived container current.
 *
 * Two packages are excluded on purpose:
 *
 *   - `@link-assistant/hive-mind` — replacing the package that owns the running
 *     process mid-flight is how you get a half-swapped bot. Hive Mind is updated
 *     by redeploying its image.
 *   - `start-command` — pinned by exact version in the Dockerfile because each
 *     bump encodes a behavioural fix Hive Mind depends on (see the pin comment
 *     in `Dockerfile`). Bumping it is a reviewed change, not a background one.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2146
 */

import { fetchJsonWithRetry, retryNetwork } from '../../network/retry.mjs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import semver from 'semver';

import { resolveBotStateDir } from '../../sessions/store.mjs';
import { withStateLock } from '../../runtime/state-lock.mjs';

import { getInstalledCodexStockManifest } from '../codex/installed-stock.mjs';
import { codexStockSkillsDigest } from '../codex/stock/skills.mjs';
import { publishBunCliUpdate, updateNativeClaude } from './agentic-cli-install.mjs';
import { sanitizeTerminalText } from '../../logging/sanitize/credential-sanitization-core.mjs';

const execFileAsync = promisify(execFile);

const STATE_FILE_NAME = 'agentic-cli-updates.json';
const CLI_UPDATE_LOCK_NAME = 'agentic-cli-update';
const DEFAULT_COMMAND_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_INSTALL_TIMEOUT_MS = 15 * 60 * 1000;

/** Default minimum gap between registry checks, so a busy bot does not poll npm continuously. */
export const DEFAULT_CLI_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * The CLIs Hive Mind drives and the operational utilities its tasks invoke, in
 * the same order the Dockerfile installs them.
 *
 * `installer: 'self'` is for Claude Code, which ships a native binary through
 * its own installer; `claude install <version>` supports staged updates and
 * `bun install -g` would fight the postinstall link (issue #1633).
 */
export const AGENTIC_CLI_TARGETS = Object.freeze([
  { id: 'claude', package: '@anthropic-ai/claude-code', binary: 'claude', installer: 'self', updateArgs: ['update'] },
  { id: 'codex', package: '@openai/codex', binary: 'codex', installer: 'bun' },
  { id: 'agent', package: '@link-assistant/agent', binary: 'agent', installer: 'bun' },
  { id: 'gemini', package: '@google/gemini-cli', binary: 'gemini', installer: 'bun' },
  { id: 'antigravity', package: 'Google Antigravity CLI', binary: 'agy', installer: 'antigravity' },
  { id: 'qwen', package: '@qwen-code/qwen-code', binary: 'qwen', installer: 'bun' },
  { id: 'copilot', package: '@github/copilot', binary: 'copilot', installer: 'bun' },
  { id: 'opencode', package: '@opencode/cli', binary: 'opencode', installer: 'bun' },
  { id: 'claude-profiles', package: '@link-assistant/claude-profiles', binary: 'claude-profiles', installer: 'bun' },
  { id: 'gh-setup-git-identity', package: 'gh-setup-git-identity', binary: 'gh-setup-git-identity', installer: 'bun' },
  { id: 'gh-pull-all', package: 'gh-pull-all', binary: 'gh-pull-all', installer: 'bun' },
  { id: 'gh-load-issue', package: 'gh-load-issue', binary: 'gh-load-issue', installer: 'bun' },
  { id: 'gh-load-pull-request', package: 'gh-load-pull-request', binary: 'gh-load-pull-request', installer: 'bun' },
  { id: 'gh-upload-log', package: 'gh-upload-log', binary: 'gh-upload-log', installer: 'bun' },
]);

/** Auto-update is on by default; operators can disable it or narrow it to a subset. */
export const isAgenticCliAutoUpdateEnabled = (env = process.env) => {
  const raw = String(env.HIVE_MIND_AGENTIC_CLI_AUTO_UPDATE ?? '')
    .trim()
    .toLowerCase();
  if (!raw) return true;
  return !['0', 'false', 'no', 'off'].includes(raw);
};

const parseIdList = value =>
  String(value ?? '')
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean);

/**
 * Resolve which CLIs this host should refresh.
 *
 * `HIVE_MIND_AGENTIC_CLI_UPDATE_ONLY` is an allow-list and
 * `HIVE_MIND_AGENTIC_CLI_UPDATE_EXCLUDE` a deny-list, both by target id.
 */
export const listAgenticCliUpdateTargets = (env = process.env, { only: requested = [] } = {}) => {
  const only = parseIdList(env.HIVE_MIND_AGENTIC_CLI_UPDATE_ONLY);
  const excluded = new Set(parseIdList(env.HIVE_MIND_AGENTIC_CLI_UPDATE_EXCLUDE));
  // A caller-supplied narrowing (issue #2202, R6: refresh the CLIs a command is
  // about to drive) intersects with the operator's allow-list rather than
  // overriding it — an operator who excluded a CLI still gets it excluded.
  const caller = parseIdList(Array.isArray(requested) ? requested.join(',') : requested);
  return AGENTIC_CLI_TARGETS.filter(target => (only.length === 0 || only.includes(target.id)) && (caller.length === 0 || caller.includes(target.id)) && !excluded.has(target.id));
};

/** First semantic version in a CLI's `--version` output, which is rarely bare. */
export const parseCliVersion = text => String(text ?? '').match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0] ?? null;

/**
 * Read one package from `bun pm ls -g` output.
 *
 * Operational utilities are not guaranteed to have a working `--version`
 * command. In particular, gh-load-issue@0.3.2 was published without the Bun
 * shebang that exists on its main branch, so the OS hands it to `/bin/sh`.
 * Bun's install inventory remains authoritative even when the executable is
 * temporarily broken upstream.
 */
export const parseBunGlobalPackageVersion = (text, packageName) => {
  const marker = `${packageName}@`;
  let installed = null;
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/^[\s├└─│]+/u, '');
    if (!line.startsWith(marker)) continue;
    const version = semver.valid(line.slice(marker.length).trim());
    if (!version || (installed && version !== installed)) return null;
    installed = version;
  }
  return installed;
};

export const resolveAgenticCliStatePath = (env = process.env) => path.join(resolveBotStateDir(env), STATE_FILE_NAME);

const record = value => value && typeof value === 'object' && !Array.isArray(value);
const validUpdate = tool => record(tool) && (!Object.hasOwn(tool, 'pending') || (record(tool.pending) && semver.valid(tool.pending.from) && semver.valid(tool.pending.to)));

/** Only a missing journal establishes that there is no interrupted refresh. */
export const readAgenticCliState = async ({ env = process.env, fsImpl = fs } = {}) => {
  try {
    const parsed = JSON.parse(await fsImpl.promises.readFile(resolveAgenticCliStatePath(env), 'utf8'));
    if (parsed?.version !== 1 || !record(parsed.tools) || !Object.values(parsed.tools).every(validUpdate)) throw new Error('Unknown update journal format.');
    return { lastCheckedAt: null, ...parsed };
  } catch (cause) {
    if (cause.code === 'ENOENT') return { version: 1, lastCheckedAt: null, tools: {} };
    throw new Error('Could not read the CLI update journal. Preserve the file and reconcile pending installs before retrying.', { cause });
  }
};

/** Persist the refresh journal atomically (async: the bot runs it, issue #3278). */
export const writeAgenticCliState = async (state, { env = process.env, fsImpl = fs } = {}) => {
  const target = resolveAgenticCliStatePath(env);
  await fsImpl.promises.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await fsImpl.promises.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx', mode: 0o600, flush: true });
    await fsImpl.promises.rename(temporary, target);
  } catch (error) {
    if (error.code !== 'EEXIST') await fsImpl.promises.rm(temporary, { force: true });
    throw error;
  }
  return state;
};

// The image dispatchers can select an independent native storage adapter.
const imageStockCommand = (target, env) => (env.HIVE_MIND_IMAGE_NATIVE_BIN && env.BUN_INSTALL && ['codex', 'gemini', 'opencode'].includes(target.id) ? path.join(env.BUN_INSTALL, 'bin', target.binary) : null);
const managedAgentIds = new Set(['claude', 'codex', 'agent', 'gemini', 'qwen', 'copilot', 'opencode']);

async function updateManagedAgent(target, version, { env, run, fsImpl }) {
  const io = fsImpl.promises;
  const userHome = env.HOME || os.homedir();
  const expected = target.installer === 'self' ? path.join(userHome, '.local/bin', target.binary) : path.join(env.BUN_INSTALL || path.join(userHome, '.bun'), 'bin', target.binary);
  const command = imageStockCommand(target, env) ?? expected;
  if (command === expected && !imageStockCommand(target, env)) {
    // Admission must protect the executable the operator will actually use.
    for (const dir of String(env.PATH ?? '')
      .split(path.delimiter)
      .filter(Boolean)) {
      const candidate = path.join(dir, target.binary);
      const exists = await io.lstat(candidate).then(
        () => true,
        () => false
      );
      if (!exists) continue;
      if (candidate !== command) throw new Error('The CLI is installed outside Hive Mind’s supported updater path.');
      break;
    }
  }
  const options = { target, version, env, run, io, command, timeout: DEFAULT_INSTALL_TIMEOUT_MS };
  if (target.installer === 'self') await updateNativeClaude(options);
  else await publishBunCliUpdate(options);
}

async function withInstalledCodexStock(tools, env) {
  const { files } = await getInstalledCodexStockManifest(env);
  const digest = codexStockSkillsDigest(files);
  const previous = Array.isArray(tools?.codex?.stockSkillDigests) ? tools.codex.stockSkillDigests : [];
  if (previous[0] === digest) return tools;
  return { ...tools, codex: { ...tools?.codex, stockSkillDigests: [...new Set([digest, ...previous])].slice(0, 8) } };
}

/** Save the admitted image stock before a later deployment replaces its CLI. */
export async function rememberInstalledCodexStock({ env = process.env, fsImpl = fs, log = console.warn } = {}) {
  if (!env.HIVE_MIND_IMAGE_NATIVE_BIN || !env.BUN_INSTALL) return;
  await withStateLock(
    CLI_UPDATE_LOCK_NAME,
    async () => {
      const state = await readAgenticCliState({ env, fsImpl });
      const tools = await withInstalledCodexStock(state.tools, env);
      if (tools !== state.tools) await writeAgenticCliState({ ...state, tools }, { env, fsImpl });
    },
    { env, fsImpl, timeoutMs: 0 }
  ).catch(() => log('Could not record the installed Codex stock catalog for the next deployment.'));
}

/**
 * Version in the package.json of the package that owns the binary on PATH.
 *
 * Issue #3469: a `--version` flag is only as good as the CLI that implements it.
 * gh-setup-git-identity@0.8.0 hard-codes `.version('0.1.0')`, and
 * @link-assistant/claude-profiles@1.2.3 lets yargs guess, which finds nvm's
 * own package.json and prints 0.40.8. Both updates succeeded, yet every idle
 * check logged "Could not update". The manifest next to the resolved binary is
 * what was installed and what the registry version describes; reading it also
 * keeps a shadowing older copy earlier on PATH from passing as updated.
 */
export const readBinaryPackageVersion = async (target, { env = process.env, fsImpl = fs } = {}) => {
  const stock = imageStockCommand(target, env);
  for (const dir of String(stock ? path.dirname(stock) : (env.PATH ?? ''))
    .split(path.delimiter)
    .filter(Boolean)) {
    let resolved;
    try {
      resolved = await fsImpl.promises.realpath(path.join(dir, target.binary));
    } catch {
      continue;
    }
    // The first match is the binary a shell would run; never look past it.
    for (let current = path.dirname(resolved); ; current = path.dirname(current)) {
      try {
        const manifest = JSON.parse(await fsImpl.promises.readFile(path.join(current, 'package.json'), 'utf8'));
        if (manifest?.name === target.package) return { version: semver.valid(manifest.version), manifestPath: path.join(current, 'package.json') };
      } catch {
        // No manifest at this level; keep walking up.
      }
      if (path.dirname(current) === current || path.basename(current) === 'node_modules') return null;
    }
  }
  return null;
};

/** Installed version of one CLI, or null when neither its manifest, its binary nor Bun inventory can identify it. */
export const readInstalledCliVersion = async (target, { run = execFileAsync, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, env = process.env, fsImpl = fs, log = null, verbose = false } = {}) => {
  if (target.installer === 'antigravity') {
    try {
      const { stdout } = await run(env.ANTIGRAVITY_PATH || target.binary, ['--version'], { encoding: 'utf8', env, timeout: timeoutMs });
      return parseCliVersion(stdout);
    } catch {
      return null;
    }
  }
  const owner = await readBinaryPackageVersion(target, { env, fsImpl });
  if (owner?.version) {
    if (verbose && log) await log(`[VERBOSE] agentic-cli-updater: ${target.id} ${owner.version} (from ${owner.manifestPath})`);
    return owner.version;
  }

  // A legacy mounted agent can execute arbitrary code even for --version.
  // These two upstream packages expose their versions through package metadata.
  if (!['codex', 'gemini'].includes(target.id)) {
    try {
      const result = await run(imageStockCommand(target, env) ?? target.binary, ['--version'], { encoding: 'utf8', timeout: timeoutMs, env });
      const version = parseCliVersion(`${result?.stdout ?? ''}${result?.stderr ?? ''}`);
      if (version) return version;
    } catch {
      // A broken entry point is exactly why the package-manager fallback exists.
    }
  }

  try {
    const result = await run('bun', ['pm', 'ls', '-g'], { encoding: 'utf8', timeout: timeoutMs, env });
    return parseBunGlobalPackageVersion(result?.stdout, target.package);
  } catch {
    // Missing Bun or an unreadable global inventory means the CLI is absent.
  }
  return null;
};

async function readAntigravityPublishedVersion({ timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
  try {
    const architecture = { x64: 'amd64', arm64: 'arm64' }[process.arch];
    if (!architecture || !['darwin', 'linux', 'win32', 'android'].includes(process.platform)) return null;
    const platform = process.platform === 'win32' ? 'windows' : process.platform;
    const linuxMusl = platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime;
    const manifest = `${platform}_${architecture}${linuxMusl ? '_musl' : ''}.json`;
    const { response, data } = await fetchJsonWithRetry(`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${manifest}`, { signal: AbortSignal.timeout(timeoutMs) }, { fetchImpl });
    return response.ok ? semver.valid(data.version) : null;
  } catch {
    return null;
  }
}

async function readNpmPublishedVersion(target, { run = execFileAsync, env = process.env, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS } = {}) {
  try {
    const result = await retryNetwork(remaining => run('npm', ['view', target.package, 'version'], { encoding: 'utf8', timeout: remaining, env }), { timeoutMs });
    return semver.valid(result?.stdout?.trim());
  } catch {
    return null;
  }
}

/** Latest version the vendor publishes for one CLI, or null when unreachable. */
export const readLatestPublishedVersion = (target, options) => (target.installer === 'antigravity' ? readAntigravityPublishedVersion(options) : readNpmPublishedVersion(target, options));

// A failed installer can already have changed the active version. The idle
// loop owns reconciliation under its lock, never retry a process as a read.
export const installAgenticCli = async (target, { run = execFileAsync, timeoutMs = DEFAULT_INSTALL_TIMEOUT_MS, env = process.env, version = 'latest' } = {}) => {
  const options = { encoding: 'utf8', timeout: timeoutMs, env };
  if (target.installer === 'antigravity') return run(env.ANTIGRAVITY_PATH || target.binary, ['update'], { ...options, env });
  if (target.installer === 'self') return run(target.binary, target.updateArgs ?? ['update'], options);
  return run('bun', ['install', '-g', `${target.package}@${version}`], options);
};

/**
 * Refresh every configured agentic CLI, but only while the host is idle.
 *
 * Idleness is the same signal `hive cleanup` trusts: a task is active when it
 * holds a process or a non-terminal start-command session. Replacing a CLI
 * binary under a running task would swap the toolchain mid-run.
 *
 * @returns {Promise<{status: 'disabled'|'busy'|'throttled'|'checked', updated: object[], upToDate: object[], failed: object[]}>}
 */
export const updateAgenticClisWhenIdle = async ({ env = process.env, fsImpl = fs, run = execFileAsync, log = null, verbose = false, getActiveTasksImpl = null, now = () => new Date(), minIntervalMs = DEFAULT_CLI_UPDATE_INTERVAL_MS, force = false, only = [], lockOptions = {}, updateManagedImpl = updateManagedAgent } = {}) => {
  if (!isAgenticCliAutoUpdateEnabled(env)) {
    if (verbose && log) await log('[VERBOSE] agentic-cli-updater: disabled by HIVE_MIND_AGENTIC_CLI_AUTO_UPDATE');
    return { status: 'disabled', updated: [], upToDate: [], failed: [] };
  }

  return withStateLock(
    CLI_UPDATE_LOCK_NAME,
    async () => {
      const state = await readAgenticCliState({ env, fsImpl });
      const nowMs = now().getTime();
      const targets = listAgenticCliUpdateTargets(env, { only }).filter(target => {
        const previous = state.tools[target.id];
        const checkedAt = Date.parse(previous?.checkedAt ?? '');
        const interval = previous?.failedCheck ? Math.min(60_000, minIntervalMs) : minIntervalMs;
        return force || (previous?.pending && !previous.failedCheck) || !Number.isFinite(checkedAt) || nowMs - checkedAt >= interval;
      });
      if (!targets.length) {
        if (verbose && log) await log('[VERBOSE] agentic-cli-updater: there are no selected CLIs due for a refresh');
        return { status: 'throttled', updated: [], upToDate: [], failed: [] };
      }

      const getActiveTasks = getActiveTasksImpl ?? (await import('../../cli/cleanup/active-tasks.mjs')).getActiveTasks;
      const activeTasks = (await getActiveTasks({ resolveBranches: false, excludeDocker: true })).filter(task => task.isolation !== 'docker');
      if (activeTasks.length > 0) {
        if (verbose && log) await log(`[VERBOSE] agentic-cli-updater: ${activeTasks.length} active task(s); deferring the CLI refresh`);
        return { status: 'busy', activeTaskCount: activeTasks.length, updated: [], upToDate: [], failed: [] };
      }

      const updated = [];
      const upToDate = [];
      const failed = [];
      let tools = { ...state.tools };

      for (let target of targets) {
        tools[target.id] = { ...tools[target.id], checkedAt: now().toISOString(), failedCheck: false };
        const installed = await readInstalledCliVersion(target, { run, env, fsImpl, log, verbose });
        const pending = tools[target.id].pending;
        if (pending && installed && pending.to === installed) {
          updated.push({ id: target.id, from: pending.from, to: installed });
          delete tools[target.id].pending;
          Object.assign(tools[target.id], { version: installed, previousVersion: pending.from, updatedAt: now().toISOString() });
          continue;
        }
        if (pending && !installed) {
          tools[target.id].failedCheck = true;
          failed.push({ id: target.id, installed, latest: pending.to, error: 'installed version unknown after interrupted update' });
          continue;
        }
        if (!installed) {
          // Not installed on this host (image variants differ); nothing to refresh.
          if (verbose && log) await log(`[VERBOSE] agentic-cli-updater: ${target.id} is not installed here; skipping`);
          continue;
        }
        // Changing to the v2 package migrates the native database on next use.
        // Existing v1 installations stay on their package during idle updates.
        if (target.id === 'opencode' && installed.startsWith('1.')) target = { ...target, package: 'opencode-ai' };

        const usesVendorUpdater = target.installer === 'antigravity';
        // The vendor version is only used to compare against the installed CLI.
        const npmVersion = usesVendorUpdater ? null : await readNpmPublishedVersion(target, { run, env });
        const latest = usesVendorUpdater ? await readAntigravityPublishedVersion() : npmVersion;
        if (!latest) {
          tools[target.id].failedCheck = true;
          const error = `could not read the published version of ${target.package}`;
          if (verbose && log) await log(`[VERBOSE] agentic-cli-updater: ${target.id}: ${error}`);
          failed.push({ id: target.id, installed, error });
          continue;
        }
        // The active version and current publication have both been read.
        // Supersede an older incomplete selection only after these probes.
        delete tools[target.id].pending;
        if (latest === installed) {
          upToDate.push({ id: target.id, version: installed });
          tools[target.id] = { ...tools[target.id], version: installed, checkedAt: now().toISOString() };
          continue;
        }

        if (log) await log(`⬆️ Updating ${target.id} ${installed} → ${latest}`);
        tools[target.id].pending = { from: installed, to: latest };
        await writeAgenticCliState({ ...state, tools }, { env, fsImpl });
        let installError;
        try {
          if (target.id === 'codex' && imageStockCommand(target, env)) {
            // Preserve provenance if the global Codex home still holds stock
            // assets written by this release after the package is replaced.
            const recorded = await withInstalledCodexStock(tools, env);
            if (recorded !== tools) {
              await writeAgenticCliState({ ...state, tools: recorded }, { env, fsImpl });
              tools = recorded;
            }
          }
          if (npmVersion && managedAgentIds.has(target.id)) await updateManagedImpl(target, npmVersion, { env, run, fsImpl });
          else await installAgenticCli(target, { run, env, version: latest });
        } catch (error) {
          const diagnostic = error?.stderr?.toString?.().trim() || error?.message || String(error);
          installError = sanitizeTerminalText(diagnostic.replace(/https?:\/\/\S+/gi, '[URL]'));
        }

        // Verify the installed package rather than trusting the installer's exit
        // code. Prefer the manifest that owns the executable, then the
        // executable itself, with Bun inventory as the fallback used for
        // temporarily broken upstream entry points.
        const after = await readInstalledCliVersion(target, { run, env, fsImpl, log, verbose });
        if (after === latest) {
          delete tools[target.id].pending;
          if (installError && log) await log(`⚠️ ${target.id} installer reported an error but version ${after} was verified: ${installError}`);
          updated.push({ id: target.id, from: installed, to: after });
          tools[target.id] = { ...tools[target.id], version: after, previousVersion: installed, updatedAt: now().toISOString(), checkedAt: now().toISOString() };
        } else {
          tools[target.id].failedCheck = true;
          // Issue #2571: the production log said "2 failed" and nothing else —
          // the install exited 0, so only this check knew why.
          const error = installError || `after install the binary reports ${after ?? 'nothing'}`;
          if (log) await log(`⚠️ Could not update ${target.id}: ${error} (expected ${latest})`);
          failed.push({ id: target.id, installed, latest, error });
        }
      }

      await writeAgenticCliState({ ...state, lastCheckedAt: now().toISOString(), tools }, { env, fsImpl });
      if (log && updated.length > 0) await log(`✅ Agentic CLIs updated while idle: ${updated.map(entry => `${entry.id} ${entry.from}→${entry.to}`).join(', ')}`);
      if (verbose && log) await log(`[VERBOSE] agentic-cli-updater: ${updated.length} updated, ${upToDate.length} current, ${failed.length} failed${failed.length > 0 ? ` (${failed.map(entry => `${entry.id}: ${entry.error}`).join('; ')})` : ''}`);
      return { status: 'checked', updated, upToDate, failed };
    },
    { env, fsImpl, log, ...lockOptions }
  );
};

export default {
  AGENTIC_CLI_TARGETS,
  DEFAULT_CLI_UPDATE_INTERVAL_MS,
  installAgenticCli,
  isAgenticCliAutoUpdateEnabled,
  listAgenticCliUpdateTargets,
  parseBunGlobalPackageVersion,
  parseCliVersion,
  readAgenticCliState,
  readBinaryPackageVersion,
  readInstalledCliVersion,
  readLatestPublishedVersion,
  resolveAgenticCliStatePath,
  updateAgenticClisWhenIdle,
  writeAgenticCliState,
};
