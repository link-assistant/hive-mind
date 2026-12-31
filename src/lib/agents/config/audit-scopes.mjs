/** Conventional and explicitly selected global configuration surfaces. */
import path from 'node:path';

export const unsafe = () => new Error('Global agent configuration has unsafe effective paths; no repair is permitted. Use absolute, normalized tool directories without links.');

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
