#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildFilteredMcpConfig } from '../prompts/useless-tools.mjs';
import { playwrightMcpOptions } from './mcp-options.mjs';
import { readRegularFileText } from '../config/regular-file.mjs';
import { parseConfigContent } from '../config/json-config.mjs';
import { locateNativeCommand } from '../agents/native/native-agent-command.mjs';
import { ensureUseM } from '../runtime/modules/use-m-bootstrap.mjs';
// Playwright MCP session-level disable/restore utilities.
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const { $ } = await use('command-stream');
const fs = (await use('fs')).promises;
const os = await use('os');
const path = (await use('path')).default;

export const getCommandResultCode = result => result?.code ?? result?.exitCode ?? null;

export const getCommandResultOutput = result => `${result?.stdout?.toString() || ''}${result?.stderr?.toString() || ''}`;

export const isCommandResultSuccess = result => getCommandResultCode(result) === 0;

export const PLAYWRIGHT_MCP_UNAVAILABLE_PATTERN = /\b(pending|disabled|failed|error|disconnected|not[-_\s]+connected|unavailable|timed[-_\s]+out)\b|(?:^|[^A-Za-z0-9_-])timeout(?:$|[^A-Za-z0-9_-])|\benabled\s*[:=]?\s*false\b/i;
export const PLAYWRIGHT_MCP_CONNECTED_PATTERN = /\b(connected|enabled)\b|[✓✔]/i;

export const getPlaywrightMcpListRows = output =>
  String(output || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.toLowerCase().includes('playwright'));

export const hasConnectedPlaywrightMcpServer = output => {
  const rows = getPlaywrightMcpListRows(output);
  if (rows.length === 0) return false;
  return rows.some(row => PLAYWRIGHT_MCP_CONNECTED_PATTERN.test(row) && !PLAYWRIGHT_MCP_UNAVAILABLE_PATTERN.test(row));
};

// `claude mcp list` / `codex mcp list` perform live health checks against every
// registered MCP server (Playwright MCP launches a browser to report status),
// which can take noticeably longer than a couple of seconds on a cold cache or
// a busy CI host. A too-aggressive `timeout` kills the probe before it answers,
// which previously aborted the entire solve (issue #1943). The probe timeout is
// therefore generous by default and overridable for slow/fast environments.
export const PLAYWRIGHT_MCP_LIST_TIMEOUT_SECONDS_DEFAULT = 30;

export const getPlaywrightMcpListTimeoutSeconds = (env = process.env) => {
  const raw = env?.PLAYWRIGHT_MCP_PREFLIGHT_TIMEOUT_SECONDS;
  const parsed = /^[0-9]+$/.test(raw) ? Number(raw) : 0;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : PLAYWRIGHT_MCP_LIST_TIMEOUT_SECONDS_DEFAULT;
};

const diagLog =
  (log, opts = { verbose: true }) =>
  async message => {
    if (log) await log(message, opts);
  };

export const hasInstalledMcpPackage = result => isCommandResultSuccess(result) && /@playwright\/mcp@\d+\./u.test(result.stdout?.toString() || '');

export const checkPlaywrightMcpPackageAvailability = async ({ log } = {}) => {
  const diag = diagLog(log);
  try {
    const timeoutSeconds = getPlaywrightMcpListTimeoutSeconds();
    const result = await $`timeout ${timeoutSeconds} npx --no-install @playwright/mcp --help 2>&1`.catch(() => null);
    if (isCommandResultSuccess(result)) {
      await diag('🎭 @playwright/mcp package is available via npx');
      return true;
    }
    const npmResult = await $`timeout ${timeoutSeconds} npm ls -g @playwright/mcp 2>&1`.catch(() => null);
    const available = hasInstalledMcpPackage(npmResult);
    await diag(`🎭 @playwright/mcp global package ${available ? 'is installed' : 'was not found'}`);
    return available;
  } catch {
    await diag('⚠️  @playwright/mcp package availability could not be verified.');
    return false;
  }
};

export const ensureConnectedPlaywrightMcpServer = async ({ list, add, hasPackage = checkPlaywrightMcpPackageAvailability, log } = {}) => {
  const diag = diagLog(log);
  try {
    const result = await list().catch(() => null);
    const code = getCommandResultCode(result);
    const output = getCommandResultOutput(result);
    const rows = getPlaywrightMcpListRows(output);
    await diag(`🎭 Playwright MCP probe: 'mcp list' exit=${code === null ? 'timeout/none' : code}, playwright rows=${rows.length}`);

    // Inconclusive probe: the `mcp list` command itself failed (timed out,
    // crashed, or its binary is missing). That tells us NOTHING about whether
    // Playwright MCP actually works, so it must not abort the whole solve as it
    // did in issue #1943. A still-connecting server is normal — Tool Search
    // loads MCP tools on demand (issue #1901) — so fall back to the local
    // @playwright/mcp package check: if the package is installed, the server can
    // connect on demand and the working session should proceed.
    if (!isCommandResultSuccess(result)) {
      const packageAvailable = await hasPackage({ log });
      await diag(`⚠️  Playwright MCP 'mcp list' probe was inconclusive (exit=${code === null ? 'timeout' : code}); @playwright/mcp package ${packageAvailable ? 'is installed, so Tool Search can connect it on demand — preflight passes' : 'is NOT installed — preflight fails'}`);
      return packageAvailable;
    }

    if (hasConnectedPlaywrightMcpServer(output)) {
      await diag('🎭 Playwright MCP reported as connected by mcp list');
      return true;
    }

    // A registration row exists but is not reported connected (pending /
    // disabled / failed). Leave it untouched (do not overwrite an intentional
    // or in-progress registration) and let the caller decide.
    if (rows.length > 0) {
      await diag('🎭 Playwright MCP is registered but not reported connected by mcp list; leaving registration unchanged');
      return false;
    }

    // No registration at all → register the default server when the package is
    // available, then re-probe.
    if (!(await hasPackage({ log }))) {
      await diag('⚠️  No Playwright MCP registration found and @playwright/mcp package is unavailable');
      return false;
    }
    await diag('🎭 No Playwright MCP registration found; registering the default server...');
    const registration = await add().catch(() => null);
    if (!isCommandResultSuccess(registration)) await diag('⚠️  Registration was not acknowledged. Checking the server list before proceeding.');
    const retryResult = await list().catch(() => null);
    const connected = isCommandResultSuccess(retryResult) && hasConnectedPlaywrightMcpServer(getCommandResultOutput(retryResult));
    await diag(`🎭 Playwright MCP registration ${connected ? 'succeeded and is now connected' : 'did not report connected after add'}`);
    return connected;
  } catch {
    await diag('⚠️  Playwright MCP preflight probe failed. Check the installed provider.');
    return false;
  }
};

export const ensureClaudePlaywrightMcpServer = async ({ log } = {}) =>
  ensureConnectedPlaywrightMcpServer({
    list: () => $`timeout ${getPlaywrightMcpListTimeoutSeconds()} claude mcp list 2>&1`,
    add: () => $`timeout ${getPlaywrightMcpListTimeoutSeconds()} claude mcp add playwright -s user -- npx -y @playwright/mcp@latest ${playwrightMcpOptions()}`,
    log,
  });

export const ensureCodexPlaywrightMcpServer = async ({ log } = {}) =>
  ensureConnectedPlaywrightMcpServer({
    list: () => $`timeout ${getPlaywrightMcpListTimeoutSeconds()} codex mcp list 2>&1`,
    add: () => $`timeout ${getPlaywrightMcpListTimeoutSeconds()} codex mcp add playwright -- npx -y @playwright/mcp@latest ${playwrightMcpOptions()}`,
    log,
  });

const SOLVE_PLAYWRIGHT_MCP_CHECKS = {
  claude: ensureClaudePlaywrightMcpServer,
  codex: ensureCodexPlaywrightMcpServer,
  opencode: checkPlaywrightMcpPackageAvailability,
  agent: checkPlaywrightMcpPackageAvailability,
  gemini: checkPlaywrightMcpPackageAvailability,
  antigravity: async options => Boolean(await locateNativeCommand('playwright-mcp', process.env.PATH).catch(() => null)) || checkPlaywrightMcpPackageAvailability(options),
  qwen: checkPlaywrightMcpPackageAvailability,
};

const SOLVE_PLAYWRIGHT_MCP_LABELS = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  agent: 'Agent',
  gemini: 'Gemini',
  antigravity: 'Antigravity CLI',
  qwen: 'Qwen Code',
};

export const getSolvePlaywrightMcpCheckTool = (argv = {}) => argv.tool || 'claude';

export const ensureSolvePlaywrightMcpReady = async ({ argv = {}, log = async () => {}, checks = SOLVE_PLAYWRIGHT_MCP_CHECKS } = {}) => {
  if (argv.playwrightMcp === false) {
    await log('🎭 Playwright MCP preflight skipped because --no-playwright-mcp is set', { verbose: true });
    return { ok: true, checkedTools: [], skipped: true };
  }

  const tool = getSolvePlaywrightMcpCheckTool(argv);
  const label = SOLVE_PLAYWRIGHT_MCP_LABELS[tool] || tool;
  const checkFn = checks[tool] || SOLVE_PLAYWRIGHT_MCP_CHECKS[tool] || checkPlaywrightMcpPackageAvailability;
  await log(`🎭 Checking Playwright MCP preflight for ${label}...`, { verbose: true });

  try {
    if (await checkFn({ log })) {
      await log(`🎭 Playwright MCP ready for ${label}`, { verbose: true });
      return { ok: true, checkedTools: [tool], skipped: false };
    }
  } catch {
    await log(`⚠️  Playwright MCP preflight check failed for ${label}`, { verbose: true });
  }

  await log('', { level: 'error' });
  await log(`❌ Playwright MCP preflight failed for ${label}`, { level: 'error' });
  await log('   Playwright support is enabled by default, so solve stops before starting an AI working session.', { level: 'error' });
  await log('   Fix the MCP registration or run with --no-playwright-mcp only when browser automation is intentionally disabled.', { level: 'error' });
  await log('');
  return { ok: false, checkedTools: [tool], skipped: false };
};

export const parseCodexMcpServerNames = output =>
  output
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('Name '))
    .map(line => line.split(/\s+/)[0])
    .filter(name => /^[A-Za-z0-9_-]+$/.test(name));

/**
 * Build session-scoped disable overrides from the Codex configuration that the
 * eventual command will actually read.
 *
 * Issue #2259: probing without `env` read the operator's CODEX_HOME even after
 * Formal AI had selected an MCP-free task home. An override for an operator
 * server then recreated that server with only `enabled=false`, which Codex
 * rejected as an invalid transport before its first model request.
 *
 * The legacy `log`-only call shape remains accepted for downstream callers.
 */
export const getCodexPlaywrightMcpDisableConfigArgs = async (options = {}) => {
  const { log, env = process.env, codexPath = env.CODEX_PATH || 'codex', cwd = process.cwd() } = typeof options === 'function' ? { log: options } : options || {};
  let names;
  try {
    const { stdout } = await promisify(execFile)(codexPath, ['mcp', 'list'], { env, cwd, timeout: 5000, killSignal: 'SIGKILL' });
    if (!stdout.trim()) throw new Error('Empty MCP inventory');
    const rows = getPlaywrightMcpListRows(stdout).filter(row => !row.startsWith('Name '));
    names = parseCodexMcpServerNames(rows.join('\n'));
    if (names.length !== rows.length) throw new Error('Invalid MCP registration name');
  } catch {
    // Older clients may not support the inventory command. Never synthesize
    // a server from the operator home when the task uses a different one.
    if (log) await log('⚠️ Codex MCP listing failed. Checking the selected config.toml only. Verify project and managed registrations separately.', { level: 'warning' });
    const home = env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
    const text = await readRegularFileText(path.resolve(cwd, home, 'config.toml'));
    if (text === null) return [];
    const { parse } = await import('smol-toml');
    try {
      const servers = parse(text, { maxDepth: 64, integersAsBigInt: 'asNeeded' }).mcp_servers ?? {};
      if (!isPlainObject(servers)) throw new Error();
      names = Object.entries(servers)
        .filter(([name, server]) => /playwright/i.test(name) || /playwright/i.test([server?.command, ...(Array.isArray(server?.args) ? server.args : [])].join(' ')))
        .map(([name]) => name);
      if (names.some(name => !/^[A-Za-z0-9_-]+$/.test(name))) throw new Error();
    } catch {
      throw new Error('Cannot verify Codex Playwright registrations. Check the selected config.toml and Codex MCP listing.');
    }
  }
  if (log) await log(`🎭 Codex Playwright MCP session disable overrides prepared for ${names.length} registration(s)`, { verbose: true });
  return names.flatMap(name => ['-c', `mcp_servers.${name}.enabled=false`]);
};

const isPlainObject = value => value && typeof value === 'object' && !Array.isArray(value);

const mergeDeep = (base, override) => {
  const result = { ...(isPlainObject(base) ? base : {}) };
  for (const [key, value] of Object.entries(isPlainObject(override) ? override : {})) {
    result[key] = isPlainObject(result[key]) && isPlainObject(value) ? mergeDeep(result[key], value) : value;
  }
  return result;
};

const pathExists = async filePath => {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
};

const findUpConfigPaths = async (startDir, filenames) => {
  const results = [];
  let dir = startDir || process.cwd();
  while (dir) {
    for (const file of filenames) results.push(path.join(dir, file));
    if (await pathExists(path.join(dir, '.git'))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return results;
};

const configFilesInDir = dir => (dir ? ['config.json', 'opencode.json', 'opencode.jsonc'].map(file => path.join(dir, file)) : []);

const isPlaywrightMcpEntry = (name, config) => {
  const haystack = `${name || ''} ${JSON.stringify(config || {})}`.toLowerCase();
  return haystack.includes('playwright');
};

export const collectPlaywrightMcpServerNames = (...configs) => {
  const names = new Set();
  for (const config of configs.flat()) {
    if (!isPlainObject(config?.mcp)) continue;
    for (const [name, mcpConfig] of Object.entries(config.mcp)) {
      if (isPlaywrightMcpEntry(name, mcpConfig)) names.add(name);
    }
  }
  return [...names];
};

export const buildPlaywrightMcpDisableConfig = (serverNames = []) => {
  const names = [...new Set(['playwright', ...serverNames].filter(Boolean))];
  const mcp = {};
  const tools = {
    '*playwright*': false,
    'mcp__playwright__*': false,
  };
  for (const name of names) {
    mcp[name] = {
      type: 'local',
      command: ['npx', '-y', '@playwright/mcp@latest'],
      enabled: false,
    };
    tools[`${name}_*`] = false;
    tools[`mcp__${name}__*`] = false;
  }
  return {
    $schema: 'https://opencode.ai/config.json',
    mcp,
    tools,
  };
};

export const mergePlaywrightMcpDisableConfigContent = (existingContent = '', serverNames = []) => {
  const existingConfig = parseConfigContent(existingContent);
  const detectedNames = collectPlaywrightMcpServerNames(existingConfig);
  const disableConfig = buildPlaywrightMcpDisableConfig([...serverNames, ...detectedNames]);
  return JSON.stringify(mergeDeep(existingConfig, disableConfig), null, 2);
};

const collectPlaywrightMcpServerNamesFromFiles = async (filePaths, env) => {
  const configs = [];
  for (const filePath of new Set(filePaths)) {
    const text = await readRegularFileText(filePath);
    if (text === null && filePath !== env.OPENCODE_CONFIG && filePath !== env.LINK_ASSISTANT_AGENT_CONFIG) continue;
    if (!text?.trim()) throw new Error('Missing or empty MCP configuration. Restore the selected file before launching.');
    configs.push(parseConfigContent(text));
  }
  return collectPlaywrightMcpServerNames(configs);
};

const getConfigHome = env => env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config');

const getOpenCodeConfigFilePaths = async ({ env = process.env, cwd = process.cwd() } = {}) => [...configFilesInDir(path.join(getConfigHome(env), 'opencode')), ...(env.OPENCODE_CONFIG ? [env.OPENCODE_CONFIG] : []), ...(await findUpConfigPaths(cwd, ['opencode.jsonc', 'opencode.json'])), ...configFilesInDir(env.OPENCODE_CONFIG_DIR)];

const getAgentConfigFilePaths = async ({ env = process.env, cwd = process.cwd() } = {}) => [...configFilesInDir(path.join(getConfigHome(env), 'link-assistant-agent')), ...(env.LINK_ASSISTANT_AGENT_CONFIG ? [env.LINK_ASSISTANT_AGENT_CONFIG] : []), ...(env.OPENCODE_CONFIG ? [env.OPENCODE_CONFIG] : []), ...(await findUpConfigPaths(cwd, ['opencode.jsonc', 'opencode.json'])), ...configFilesInDir(path.join(cwd, '.link-assistant-agent')), ...configFilesInDir(path.join(cwd, '.opencode')), ...configFilesInDir(env.LINK_ASSISTANT_AGENT_CONFIG_DIR), ...configFilesInDir(env.OPENCODE_CONFIG_DIR)];

export const getOpenCodePlaywrightMcpDisableEnv = async ({ env = process.env, cwd = process.cwd(), includeConfigFiles = true, log } = {}) => {
  const inlineConfig = env.OPENCODE_CONFIG_CONTENT || '';
  const names = collectPlaywrightMcpServerNames(parseConfigContent(inlineConfig));
  if (includeConfigFiles) {
    names.push(...(await collectPlaywrightMcpServerNamesFromFiles(await getOpenCodeConfigFilePaths({ env, cwd }), env)));
  }
  const uniqueNames = [...new Set(names)];
  const displayNames = [...new Set(['playwright', ...uniqueNames])];
  if (log) await log(`🎭 OpenCode Playwright MCP disabled through OPENCODE_CONFIG_CONTENT for ${displayNames.length} registration(s)`, { verbose: true });
  return {
    OPENCODE_CONFIG_CONTENT: mergePlaywrightMcpDisableConfigContent(inlineConfig, uniqueNames),
  };
};

export const getAgentPlaywrightMcpDisableEnv = async ({ env = process.env, cwd = process.cwd(), includeConfigFiles = true, log } = {}) => {
  const agentInlineConfig = env.LINK_ASSISTANT_AGENT_CONFIG_CONTENT || env.OPENCODE_CONFIG_CONTENT || '';
  const names = collectPlaywrightMcpServerNames(parseConfigContent(agentInlineConfig), parseConfigContent(env.OPENCODE_CONFIG_CONTENT || ''));
  if (includeConfigFiles) {
    names.push(...(await collectPlaywrightMcpServerNamesFromFiles(await getAgentConfigFilePaths({ env, cwd }), env)));
  }
  const uniqueNames = [...new Set(names)];
  const displayNames = [...new Set(['playwright', ...uniqueNames])];
  const configContent = mergePlaywrightMcpDisableConfigContent(agentInlineConfig, uniqueNames);
  if (log) await log(`🎭 Agent Playwright MCP disabled through LINK_ASSISTANT_AGENT_CONFIG_CONTENT for ${displayNames.length} registration(s)`, { verbose: true });
  return {
    LINK_ASSISTANT_AGENT_CONFIG_CONTENT: configContent,
    OPENCODE_CONFIG_CONTENT: mergePlaywrightMcpDisableConfigContent(env.OPENCODE_CONFIG_CONTENT || agentInlineConfig, uniqueNames),
  };
};

/** Build a temporary MCP config JSON excluding Playwright, for use with --strict-mcp-config */
export const buildMcpConfigWithoutPlaywright = async log => buildFilteredMcpConfig({ excludePlaywright: true, filterUseless: false, log });

/** Cascade --no-playwright-mcp to disable related flags */
// Issue #2319: every model gets the same Playwright MCP default. The 547 identical
// browser_click calls of issue #2247 are stopped by the repeated-tool-call
// breaker, which covers every tool and model (issue #2316).
export const cascadePlaywrightMcpDisable = async (argv, log) => {
  if (argv.playwrightMcp === false) {
    if (log) await log('🎭 Playwright MCP physically disabled via --no-playwright-mcp', { verbose: true });
    argv.promptPlaywrightMcp = false;
    argv.playwrightMcpAutoCleanup = false;
    if (log) await log('ℹ️  --prompt-playwright-mcp and --playwright-mcp-auto-cleanup also disabled', { verbose: true });
  }
};
