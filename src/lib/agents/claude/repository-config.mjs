/**
 * Per-task Claude Code configuration declared by the checked-out repository (issue #3785).
 *
 * Verified with Claude Code 2.1.319 (experiments/issue-3785):
 *   - `.claude/skills` in the checkout already load natively;
 *   - `.mcp.json` servers stay "pending approval" in headless runs, and the
 *     `--strict-mcp-config` that Hive Mind passes (issue #1627) drops them;
 *   - plugins a repository enables in `.claude/settings.json` are neither
 *     installed nor loaded by a headless run.
 *
 * This module turns those declarations into per-session arguments only:
 * repository MCP servers are merged into the session's temporary strict MCP
 * config, and repository plugins are materialized in a private temporary
 * directory and passed with `--plugin-dir`. Nothing is written to `~/.claude`,
 * `~/.claude.json` or any other task, and the temporary directory is removed
 * when the process exits.
 */

import { retryFreshClone } from '../../git/fresh-clone.mjs';
import { wrapRunnerWithTransientRetry } from '../../github/operation-retry.mjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = wrapRunnerWithTransientRetry(promisify(execFile));
import { isWithin, isPlainObject, readContainedJson, readRepositoryMcpServers, mergeRepositoryMcpServers } from './repository-mcp.mjs';
export { readRepositoryMcpServers, mergeRepositoryMcpServers };
class PluginWarning extends Error {}

const NAME = /^[a-z0-9][a-z0-9._-]*$/iu;
const GITHUB_REPO = /^[a-z0-9][a-z0-9-]*\/[a-z0-9._-]+$/iu;
const GIT_URL = /^(?:https:\/\/|git@)[^\s]+$/u;
const CLONE_TIMEOUT_MS = 120_000;

/** Marketplaces Claude Code knows without a repository declaration. */
export const KNOWN_CLAUDE_MARKETPLACES = Object.freeze({ 'claude-plugins-official': Object.freeze({ source: 'github', repo: 'anthropics/claude-plugins-official' }) });

/** Plugins the repository enables in its committed `.claude/settings.json`. */
export async function readRepositoryClaudePluginDeclarations({ projectDir } = {}) {
  if (!projectDir) return { plugins: [], marketplaces: {}, warnings: [] };
  const { value, error } = await readContainedJson(path.join(projectDir, '.claude', 'settings.json'), projectDir);
  if (error) return { plugins: [], marketplaces: {}, warnings: [`${error}; repository Claude plugins were not loaded.`] };
  const enabled = isPlainObject(value?.enabledPlugins) ? value.enabledPlugins : {};
  const plugins = [];
  for (const [id, on] of Object.entries(enabled)) {
    const [name, marketplace, ...rest] = id.split('@');
    if (on === true && rest.length === 0 && NAME.test(name || '') && NAME.test(marketplace || '')) plugins.push({ id, name, marketplace });
  }
  const marketplaces = {};
  for (const [name, entry] of Object.entries(isPlainObject(value?.extraKnownMarketplaces) ? value.extraKnownMarketplaces : {})) {
    if (NAME.test(name) && isPlainObject(entry?.source)) marketplaces[name] = entry.source;
  }
  return { plugins: plugins.sort((left, right) => left.id.localeCompare(right.id)), marketplaces, warnings: [] };
}

const git = (args, cwd) => execFileAsync('git', args, { cwd, timeout: CLONE_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

/** Shallow clone; a pinned `sha` is fetched and checked out when the ref tip differs. */
const defaultClone = async ({ url, ref, sha, destination }) => {
  await retryFreshClone(destination, () => git(['clone', '--quiet', '--depth', '1', ...(ref ? ['--branch', ref] : []), '--', url, destination]));
  if (!sha) return;
  const { stdout } = await git(['rev-parse', 'HEAD'], destination);
  if (stdout.trim() === sha) return;
  await git(['fetch', '--quiet', '--depth', '1', 'origin', sha], destination);
  await git(['checkout', '--quiet', '--detach', sha], destination);
  if ((await git(['rev-parse', 'HEAD'], destination)).stdout.trim() !== sha) throw new PluginWarning('Pinned plugin checkout could not be verified');
};

const cloneUrlFor = source => {
  if (source?.source === 'github' && GITHUB_REPO.test(String(source.repo || ''))) return `https://github.com/${source.repo}.git`;
  if (['git', 'url', 'git-subdir'].includes(source?.source) && GIT_URL.test(String(source.url || ''))) return source.url;
  return null;
};

/**
 * Materialize every repository-enabled Claude plugin into `workDir` and return
 * the directories to pass with `--plugin-dir`. Failures are warnings: a plugin
 * that cannot be fetched must not break the task or fall back to host state.
 */
export async function materializeRepositoryClaudePlugins({ projectDir, workDir, declarations, clone = defaultClone } = {}) {
  const declared = declarations || (await readRepositoryClaudePluginDeclarations({ projectDir }));
  const warnings = [...declared.warnings];
  const pluginDirs = [];
  const loaded = [];
  const marketplaceRoots = new Map();
  let counter = 0;
  const fetchInto = async (source, label) => {
    const url = cloneUrlFor(source);
    if (!url) throw new PluginWarning(`unsupported source for ${label}`);
    const destination = path.join(workDir, `${String((counter += 1)).padStart(2, '0')}-${label.replace(/[^a-z0-9._-]/giu, '_')}`);
    const text = key => (typeof source[key] === 'string' && /^[\w./-]+$/u.test(source[key]) && !source[key].startsWith('-') ? source[key] : undefined);
    if (source.ref !== undefined && !text('ref')) throw new PluginWarning('Invalid plugin ref');
    if (source.sha !== undefined && (typeof source.sha !== 'string' || !/^[0-9a-f]{40}$/u.test(source.sha))) throw new PluginWarning('Invalid plugin SHA pin');
    await clone({ url, ref: text('ref'), sha: source.sha, destination });
    const root = await fs.promises.realpath(destination);
    if (!isWithin(root, await fs.promises.realpath(workDir))) throw new PluginWarning('Clone directory escapes the session');
    if (source.source !== 'git-subdir') return root;
    const subdirectory = await fs.promises.realpath(path.resolve(root, String(source.path || '')));
    if (!isWithin(subdirectory, root)) throw new PluginWarning(`${label} path escapes its repository`);
    return subdirectory;
  };
  const marketplaceRoot = async marketplace => {
    if (marketplaceRoots.has(marketplace)) return marketplaceRoots.get(marketplace);
    const source = declared.marketplaces[marketplace] || KNOWN_CLAUDE_MARKETPLACES[marketplace];
    let root;
    if (!source) throw new PluginWarning(`marketplace '${marketplace}' is not declared in .claude/settings.json extraKnownMarketplaces`);
    if (source.source === 'directory') {
      const candidate = path.resolve(projectDir, String(source.path || ''));
      const canonical = await fs.promises.realpath(candidate);
      if (!isWithin(canonical, await fs.promises.realpath(projectDir))) throw new PluginWarning(`marketplace '${marketplace}' directory is outside the checkout`);
      root = canonical;
    } else root = await fetchInto(source, `marketplace-${marketplace}`);
    marketplaceRoots.set(marketplace, root);
    return root;
  };
  for (const plugin of declared.plugins) {
    try {
      const root = await marketplaceRoot(plugin.marketplace);
      const { value: manifest, error } = await readContainedJson(path.join(root, '.claude-plugin', 'marketplace.json'), root);
      if (!manifest) throw new PluginWarning(error || 'Missing marketplace manifest');
      const entry = (Array.isArray(manifest.plugins) ? manifest.plugins : []).find(candidate => candidate?.name === plugin.name);
      if (!entry) throw new PluginWarning(`plugin '${plugin.name}' is not listed by marketplace '${plugin.marketplace}'`);
      let directory;
      if (typeof entry.source === 'string') {
        const pluginRoot = typeof manifest.metadata?.pluginRoot === 'string' && !entry.source.startsWith('./') ? manifest.metadata.pluginRoot : '';
        directory = await fs.promises.realpath(path.resolve(root, pluginRoot, entry.source));
        if (!isWithin(directory, root)) throw new PluginWarning(`plugin '${plugin.name}' source escapes its marketplace`);
      } else directory = await fetchInto(entry.source, `plugin-${plugin.name}`);
      if (!(await fs.promises.stat(directory)).isDirectory()) throw new PluginWarning('Expected a plugin directory');
      await fs.promises.access(directory, fs.constants.X_OK | fs.constants.R_OK);
      pluginDirs.push(directory);
      loaded.push(plugin.id);
    } catch (error) {
      const reason = error instanceof PluginWarning ? error.message : 'Check plugin access, repository and revision';
      warnings.push(`Repository Claude plugin ${plugin.id} was not loaded: ${reason}`);
    }
  }
  return { pluginDirs, loaded, warnings };
}

/**
 * Resolve `--plugin-dir` arguments for one session. The returned `cleanup`
 * removes the private plugin directory; it is also registered for process exit.
 */
export async function resolveRepositoryClaudePluginArgs({ projectDir, log = async () => {}, clone } = {}) {
  const declarations = await readRepositoryClaudePluginDeclarations({ projectDir });
  if (declarations.plugins.length === 0) {
    for (const warning of declarations.warnings) await log(`⚠️  ${warning}`);
    return { args: [], loaded: [], cleanup: async () => {} };
  }
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hive-mind-claude-plugins-'));
  const removeSync = () => fs.rmSync(workDir, { recursive: true, force: true }); // hive-sync-ok: exit handler, async work cannot run at exit
  process.once('exit', removeSync); // hive-sync-ok: registers the exit-handler cleanup once per task
  const retain = () => process.removeListener('exit', removeSync); // hive-sync-ok: CLI exit-handler cleanup
  const cleanup = async () => {
    retain();
    await fs.promises.rm(workDir, { recursive: true, force: true });
  };
  try {
    const { pluginDirs, loaded, warnings } = await materializeRepositoryClaudePlugins({ projectDir, workDir, declarations, clone });
    for (const warning of warnings) await log(`⚠️  ${warning}`);
    if (loaded.length > 0) await log(`🔌 Repository Claude plugins loaded for this session only: ${loaded.join(', ')}`);
    return { args: pluginDirs.flatMap(directory => ['--plugin-dir', directory]), loaded, cleanup, retain };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

// Cache only across attempts of one run, even if another task shares its checkout.
export function createClaudeSessionFiles({ projectDir, log, clone }) {
  const files = new Set();
  let plugins;
  return {
    track(file) {
      if (file) files.add(file);
    },
    plugins: () => (plugins ??= resolveRepositoryClaudePluginArgs({ projectDir, log, clone })),
    async retain() {
      if (plugins) (await plugins).retain?.();
      files.clear();
      plugins = null;
    },
    async cleanup() {
      const work = Array.from(files, file => fs.promises.rm(file, { force: true }));
      if (plugins) work.push(plugins.then(result => result.cleanup()));
      const results = await Promise.allSettled(work);
      if (results.some(result => result.status === 'rejected')) await log('⚠️ Claude session file cleanup failed. Check the temporary directory.', { level: 'warning' });
    },
  };
}

export default { KNOWN_CLAUDE_MARKETPLACES, materializeRepositoryClaudePlugins, mergeRepositoryMcpServers, readRepositoryClaudePluginDeclarations, readRepositoryMcpServers, resolveRepositoryClaudePluginArgs };
