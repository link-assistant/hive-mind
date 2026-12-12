/** Conventional and explicitly selected global configuration surfaces. */
import path from 'node:path';

const unsafe = () => new Error('Global agent configuration has unsafe effective paths; no repair is permitted. Use absolute, normalized tool directories without links.');

/** Codex 0.164.0 selects <name>.config.toml with --profile. Enumerate only
 * native-selectable names, without reading auth/history or allocating an
 * unbounded directory listing. File safety is checked by the audit validator.
 */
export function codexProfileConfigPaths({ configDir, fsImpl }) {
  let directory;
  try {
    // hive-sync-ok: bounded startup admission must enumerate profiles without yielding after its validated snapshot.
    directory = fsImpl.opendirSync(configDir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw unsafe();
  }
  const profiles = [];
  try {
    let entry;
    let count = 0;
    // hive-sync-ok: this startup scan stops after 10,001 entries and reads no auth/history file contents.
    while ((entry = directory.readSync()) !== null) {
      if (++count > 10_000) throw unsafe();
      if (/^[a-zA-Z0-9_-]+\.config\.toml$/u.test(entry.name)) profiles.push(path.join(configDir, entry.name));
    }
  } catch {
    throw unsafe();
  } finally {
    // hive-sync-ok: close the startup scan descriptor before admission or repair continues.
    directory.closeSync();
  }
  return profiles.sort();
}

const ALL_AUDITED_TOOLS = ['claude', 'codex', 'gemini', 'qwen', 'opencode', 'agent', 'antigravity'];
const XDG_TOOL_CONFIG_ENV = { opencode: 'OPENCODE_CONFIG', agent: 'LINK_ASSISTANT_AGENT_CONFIG' };

export const XDG_TOOL_CONFIG_SELECTORS = Object.values(XDG_TOOL_CONFIG_ENV).flatMap(name => [name, `${name}_CONTENT`]);

export function selectedXdgToolConfig(tool, env) {
  const fileKey = XDG_TOOL_CONFIG_ENV[tool];
  if (!fileKey) return {};
  const inlineKey = `${fileKey}_CONTENT`;
  return { file: env[fileKey] ? path.resolve(env[fileKey]) : null, inlineKey, inline: env[inlineKey] };
}

const validateOverridePath = override => {
  if (override !== undefined && (typeof override !== 'string' || (override !== '' && (!path.isAbsolute(override) || path.normalize(override) !== override || override === path.parse(override).root || /[\0\r\n]/u.test(override))))) throw unsafe();
};

const resolveConventionalToolDir = ({ name, homeDir, env }) => {
  if (name === 'opencode' || name === 'agent') {
    const xdgConfigHome = env.XDG_CONFIG_HOME;
    validateOverridePath(xdgConfigHome);
    const configRoot = xdgConfigHome || path.join(homeDir, '.config');
    return path.join(configRoot, name === 'opencode' ? 'opencode' : 'link-assistant-agent');
  }
  if (name === 'antigravity') return path.join(homeDir, '.gemini', 'antigravity-cli');
  return path.join(homeDir, `.${name}`);
};

const resolveToolOverride = ({ name, env }) => {
  if (name === 'claude') return env.CLAUDE_CONFIG_DIR;
  if (name === 'codex') return env.CODEX_HOME;
  if (name === 'gemini') {
    validateOverridePath(env.GEMINI_CLI_HOME);
    return env.GEMINI_CLI_HOME && path.join(env.GEMINI_CLI_HOME, '.gemini');
  }
  if (name === 'opencode') return env.OPENCODE_CONFIG_DIR;
  if (name === 'agent') return env.LINK_ASSISTANT_AGENT_CONFIG_DIR;
  if (name === 'antigravity') return env.ANTIGRAVITY_CLI_HOME;
  return undefined;
};

export function agentConfigAuditScopes({ tool = 'all', homeDir, env = {} }) {
  const scopes = [];
  for (const name of tool === 'all' ? ALL_AUDITED_TOOLS : [tool]) {
    if (!ALL_AUDITED_TOOLS.includes(name)) continue;
    const conventional = resolveConventionalToolDir({ name, homeDir, env });
    const override = resolveToolOverride({ name, env });
    validateOverridePath(override);
    for (const configDir of new Set([conventional, override || conventional])) {
      scopes.push({ tool: name, configDir, conventional, additional: configDir !== conventional });
    }
  }
  return scopes;
}
