/**
 * One-way, zero-leakage provider and credential projection from the root
 * container into Docker task containers (issue #4271).
 *
 * - Never mounts entire tool config roots (`~/.claude`, `~/.codex`, etc.).
 * - Strips capabilities (`plugins`, `marketplaces`, `enabledPlugins`,
 *   `extraKnownMarketplaces`, `extensions`, `skills`, `hooks`, `mcpServers`,
 *   `mcp_servers`, global instructions) before projecting settings.
 * - Passes env vars via bare `-e NAME` + child process `env` (never putting
 *   secret values in CLI argv or verbose logs) and injects sanitized files
 *   via `docker exec -i` before releasing the task start gate.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseEnv } from 'node:util';
import { parse as parseToml } from 'smol-toml';
import { resolveClaudeConfigDirectory } from './claude-paths.lib.mjs';
import { CLAUDE_PROMPT_CACHE_DEFAULTS } from './claude-prompt-cache.lib.mjs';
import { REQUIRED_CLAUDE_QUIET_ATTRIBUTION, REQUIRED_CLAUDE_QUIET_ENV, REQUIRED_CLAUDE_QUIET_PERMISSIONS, REQUIRED_CLAUDE_QUIET_SETTINGS } from './claude-quiet-config.lib.mjs';
import { sanitizeCodexOperatorConfig } from './codex-capability-preflight.lib.mjs';
import { DOCKER_CONTAINER_HOME } from './isolation-runner.git-config.lib.mjs';
import { parseConfigContent } from './json-config.lib.mjs';

const VALID_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const MAX_PROJECTED_BYTES = 1024 * 1024;
const RESERVED_ENV_NAMES = new Set(['HOME', 'PATH', 'NODE_OPTIONS', 'RUST_LOG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'HIVE_MIND_CLAUDE_AUTH_IDENTITY', 'CODEX_HOME', 'CODEX_SQLITE_HOME', 'CODEX_AUTH_HOME', 'HIVE_MIND_CODEX_AUTH_IDENTITY', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'HIVE_MIND_USE_ROUTER', 'HIVE_MIND_ROUTER_TOKEN', 'HIVE_MIND_ROUTER_URL', 'HIVE_MIND_SHARED_TOOL_DATA', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES']);

const CLAUDE_PROVIDER_ENV_KEYS = new Set(['API_TIMEOUT_MS', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_SUBAGENT_MODEL']);
const CLAUDE_BEDROCK_ENV_KEYS = new Set(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'AWS_REGION', 'AWS_DEFAULT_REGION']);
const CLAUDE_VERTEX_ENV_KEYS = new Set(['GOOGLE_APPLICATION_CREDENTIALS', 'CLOUD_ML_REGION']);
const CLAUDE_FOUNDRY_ENV_KEYS = new Set(['AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_TENANT_ID']);
const GEMINI_PROVIDER_ENV_KEYS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_ACCESS_TOKEN', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_GCA', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION'];
const QWEN_PROVIDER_ENV_KEYS = ['QWEN_API_KEY', 'QWEN_BASE_URL', 'DASHSCOPE_API_KEY', 'DASHSCOPE_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL'];
const ANTIGRAVITY_PROVIDER_ENV_KEYS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'ANTIGRAVITY_API_KEY'];
const SHARED_OPENAI_PROVIDER_ENV_KEYS = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_ORGANIZATION', 'OPENAI_PROJECT'];
const OPENCODE_AGENT_PROVIDER_ENV_KEYS = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'OPENROUTER_API_KEY', 'ZAI_API_KEY', 'ZHIPU_API_KEY', 'OPENCODE_API_KEY', 'KILO_API_KEY', 'KILOCODE_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY', 'DEEPSEEK_API_KEY', 'XAI_API_KEY', 'TOGETHER_API_KEY', 'AZURE_OPENAI_API_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION'];

const CAPABILITY_KEYS_TO_STRIP = new Set(['plugins', 'plugin', 'marketplaces', 'enabledPlugins', 'extraKnownMarketplaces', 'extensions', 'skills', 'hooks', 'mcp', 'mcpServers', 'mcp_servers', 'instructions', 'contextFileName', 'outputStyle']);

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isAllowedEnvName = name => typeof name === 'string' && VALID_ENV_NAME.test(name) && !RESERVED_ENV_NAMES.has(name);

async function readRegularFileText(filePath, fsImpl = fs) {
  let handle;
  try {
    handle = await fsImpl.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_PROJECTED_BYTES) return null;
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) return buffer.toString('utf8', 0, offset);
      offset += bytesRead;
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

async function readRegularJson(filePath, fsImpl = fs) {
  const text = await readRegularFileText(filePath, fsImpl);
  if (!text || !text.trim()) return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stripCapabilityKeys(obj) {
  if (Array.isArray(obj)) return obj.map(stripCapabilityKeys);
  if (!isPlainObject(obj)) return obj;
  return Object.fromEntries(
    Object.entries(obj)
      .filter(([key]) => !CAPABILITY_KEYS_TO_STRIP.has(key))
      .map(([key, value]) => [key, stripCapabilityKeys(value)])
  );
}

function collectEnvRefsFromJson(value, out) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/gu)) {
      if (isAllowedEnvName(match[1])) out.add(match[1]);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectEnvRefsFromJson(entry, out);
    return;
  }
  if (isPlainObject(value)) {
    for (const entry of Object.values(value)) collectEnvRefsFromJson(entry, out);
  }
}

function addEnvValue(envMap, name, value) {
  if (!isAllowedEnvName(name) || value === undefined || value === null || value === '') return;
  envMap[name] = String(value);
}

const enabled = value => value === '1' || value === 'true';

function claudeSettingsPaths(claudeConfigDir, env) {
  const authority = env.CLAUDE_SECURESTORAGE_CONFIG_DIR || path.join(claudeConfigDir, '.hive-mind-auth', 'claude');
  return [path.join(claudeConfigDir, 'settings.json'), path.join(authority, 'settings.json')];
}

async function readClaudeUserConfig(claudeConfigDir, homeDir, fsImpl) {
  return (await readRegularJson(path.join(claudeConfigDir, '.claude.json'), fsImpl)) || readRegularJson(path.join(homeDir, '.claude.json'), fsImpl);
}

async function readClaudeProviderSettings(claudeConfigDir, env, fsImpl) {
  const sources = [];
  let operatorModel;
  for (const filePath of claudeSettingsPaths(claudeConfigDir, env)) {
    const parsed = await readRegularJson(filePath, fsImpl);
    if (!parsed) continue;
    if (typeof parsed.model === 'string' && parsed.model.trim()) operatorModel = parsed.model;
    if (isPlainObject(parsed.env)) sources.push(parsed.env);
  }
  sources.push(env);
  const settingsEnv = {};
  for (const source of sources) {
    for (const [key, value] of Object.entries(source)) {
      if (CLAUDE_PROVIDER_ENV_KEYS.has(key) || CLAUDE_BEDROCK_ENV_KEYS.has(key) || CLAUDE_VERTEX_ENV_KEYS.has(key) || CLAUDE_FOUNDRY_ENV_KEYS.has(key) || key.startsWith('ANTHROPIC_') || key.startsWith('VERTEX_REGION_CLAUDE_')) {
        addEnvValue(settingsEnv, key, value);
      }
    }
  }
  for (const [mode, keys] of [
    ['CLAUDE_CODE_USE_BEDROCK', CLAUDE_BEDROCK_ENV_KEYS],
    ['CLAUDE_CODE_USE_VERTEX', CLAUDE_VERTEX_ENV_KEYS],
    ['CLAUDE_CODE_USE_FOUNDRY', CLAUDE_FOUNDRY_ENV_KEYS],
  ]) {
    if (enabled(settingsEnv[mode])) continue;
    for (const key of keys) delete settingsEnv[key];
  }
  return { settingsEnv, operatorModel };
}

/** Whether Claude can use configured provider credentials without its OAuth credential file. */
export async function hasClaudeApiKeyAuthAsync({ env = process.env, homeDir = os.homedir(), fsImpl = fs } = {}) {
  const claudeConfigDir = resolveClaudeConfigDirectory(env, homeDir);
  const { settingsEnv } = await readClaudeProviderSettings(claudeConfigDir, env, fsImpl);
  if (settingsEnv.ANTHROPIC_AUTH_TOKEN || settingsEnv.ANTHROPIC_API_KEY || settingsEnv.CLAUDE_CODE_OAUTH_TOKEN) return true;
  if (enabled(settingsEnv.CLAUDE_CODE_USE_BEDROCK) && (settingsEnv.AWS_BEARER_TOKEN_BEDROCK || (settingsEnv.AWS_ACCESS_KEY_ID && settingsEnv.AWS_SECRET_ACCESS_KEY))) return true;
  if (enabled(settingsEnv.CLAUDE_CODE_USE_VERTEX) && settingsEnv.GOOGLE_APPLICATION_CREDENTIALS) return true;
  if (enabled(settingsEnv.CLAUDE_CODE_USE_FOUNDRY) && (settingsEnv.ANTHROPIC_FOUNDRY_API_KEY || settingsEnv.ANTHROPIC_FOUNDRY_AUTH_TOKEN || (settingsEnv.AZURE_CLIENT_ID && settingsEnv.AZURE_CLIENT_SECRET && settingsEnv.AZURE_TENANT_ID))) return true;
  const claudeJson = await readClaudeUserConfig(claudeConfigDir, homeDir, fsImpl);
  return typeof claudeJson?.primaryApiKey === 'string' && Boolean(claudeJson.primaryApiKey.trim());
}

async function projectGoogleApplicationCredentials(envMap, copies, targetDir, tool, fsImpl) {
  if (!envMap.GOOGLE_APPLICATION_CREDENTIALS) return;
  const credentials = await readRegularJson(envMap.GOOGLE_APPLICATION_CREDENTIALS, fsImpl);
  if (!credentials) throw new Error(`${tool} application credentials could not be projected from GOOGLE_APPLICATION_CREDENTIALS.`);
  const target = path.posix.join(targetDir, 'hive-google-application-credentials.json');
  copies.push({ target, content: `${JSON.stringify(credentials)}\n` });
  envMap.GOOGLE_APPLICATION_CREDENTIALS = target;
}

async function planClaudeProjection({ env, homeDir, fsImpl }) {
  const claudeConfigDir = resolveClaudeConfigDirectory(env, homeDir);
  const targetDir = path.posix.join(DOCKER_CONTAINER_HOME, '.claude');
  const copies = [];
  const { settingsEnv, operatorModel } = await readClaudeProviderSettings(claudeConfigDir, env, fsImpl);
  await projectGoogleApplicationCredentials(settingsEnv, copies, targetDir, 'Claude', fsImpl);

  if (Object.keys(settingsEnv).length > 0 || operatorModel) {
    const projectedSettings = {
      ...REQUIRED_CLAUDE_QUIET_SETTINGS,
      ...CLAUDE_PROMPT_CACHE_DEFAULTS,
      attribution: { ...REQUIRED_CLAUDE_QUIET_ATTRIBUTION },
      permissions: { ...REQUIRED_CLAUDE_QUIET_PERMISSIONS },
      ...(operatorModel ? { model: operatorModel } : {}),
      env: { ...REQUIRED_CLAUDE_QUIET_ENV, ...settingsEnv },
    };
    copies.push({ target: path.posix.join(targetDir, 'settings.json'), content: `${JSON.stringify(projectedSettings, null, 2)}\n` });
  }

  const claudeJson = await readClaudeUserConfig(claudeConfigDir, homeDir, fsImpl);
  if (claudeJson) {
    const projectedClaudeJson = {};
    if (claudeJson.hasCompletedOnboarding !== undefined) projectedClaudeJson.hasCompletedOnboarding = claudeJson.hasCompletedOnboarding;
    if (typeof claudeJson.primaryApiKey === 'string' && claudeJson.primaryApiKey) projectedClaudeJson.primaryApiKey = claudeJson.primaryApiKey;
    if (isPlainObject(claudeJson.customApiKeyResponses)) projectedClaudeJson.customApiKeyResponses = claudeJson.customApiKeyResponses;
    if (Object.keys(projectedClaudeJson).length > 0) {
      copies.push({ target: path.posix.join(DOCKER_CONTAINER_HOME, '.claude.json'), content: `${JSON.stringify(projectedClaudeJson, null, 2)}\n` });
    }
  }
  return { env: settingsEnv, copies };
}

async function planCodexProjection({ env, homeDir, fsImpl }) {
  const codexHome = env.CODEX_HOME || path.join(homeDir, '.codex');
  const copies = [];
  const envMap = Object.create(null);
  const envKeys = new Set(SHARED_OPENAI_PROVIDER_ENV_KEYS);

  const configText = await readRegularFileText(path.join(codexHome, 'config.toml'), fsImpl);
  if (configText !== null) {
    try {
      const parsed = parseToml(configText, { integersAsBigInt: 'asNeeded' });
      if (isPlainObject(parsed.model_providers)) {
        for (const provider of Object.values(parsed.model_providers)) {
          if (isPlainObject(provider) && isAllowedEnvName(provider.env_key)) envKeys.add(provider.env_key);
        }
      }
      const sanitizedToml = sanitizeCodexOperatorConfig(configText);
      copies.push({ target: path.posix.join(DOCKER_CONTAINER_HOME, '.codex', 'config.toml'), content: sanitizedToml });
    } catch {
      // Malformed config.toml will be caught by config audit / preflight.
    }
  }
  for (const key of envKeys) if (Object.hasOwn(env, key)) addEnvValue(envMap, key, env[key]);
  return { env: envMap, copies };
}

async function planGeminiFamilyProjection({ tool, env, homeDir, fsImpl, nativeAuth }) {
  const dirName = tool === 'qwen' ? '.qwen' : '.gemini';
  const baseDir = tool === 'gemini' && env.GEMINI_CLI_HOME ? path.join(env.GEMINI_CLI_HOME, '.gemini') : path.join(homeDir, dirName);
  const targetDir = path.posix.join(DOCKER_CONTAINER_HOME, dirName);
  const copies = [];
  const envMap = {};
  const providerKeys = tool === 'qwen' ? QWEN_PROVIDER_ENV_KEYS : GEMINI_PROVIDER_ENV_KEYS;

  const settings = await readRegularJson(path.join(baseDir, 'settings.json'), fsImpl);
  if (settings) {
    const sanitized = stripCapabilityKeys(settings);
    copies.push({ target: path.posix.join(targetDir, 'settings.json'), content: `${JSON.stringify(sanitized, null, 2)}\n` });
  }
  if (!nativeAuth) {
    for (const fileName of tool === 'gemini' ? ['oauth_creds.json', 'google_accounts.json', 'installation_id'] : ['oauth_creds.json', 'installation_id']) {
      const text = await readRegularFileText(path.join(baseDir, fileName), fsImpl);
      if (text !== null) copies.push({ target: path.posix.join(targetDir, fileName), content: text });
    }
  }
  const dotEnvFile = await readRegularFileText(path.join(baseDir, '.env'), fsImpl);
  const dotEnv = dotEnvFile ? parseEnv(dotEnvFile) : {};
  for (const key of providerKeys) addEnvValue(envMap, key, env[key] ?? dotEnv[key]);
  if (tool === 'gemini') await projectGoogleApplicationCredentials(envMap, copies, targetDir, 'Gemini', fsImpl);
  return { env: envMap, copies };
}

async function planAntigravityProjection({ env, homeDir, fsImpl }) {
  const agyDir = env.ANTIGRAVITY_CLI_HOME || path.join(homeDir, '.gemini', 'antigravity-cli');
  const agyConfigDir = path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'antigravity');
  const copies = [];
  const envMap = {};

  const oauthToken = await readRegularFileText(path.join(agyDir, 'antigravity-oauth-token'), fsImpl);
  if (oauthToken !== null) copies.push({ target: path.posix.join(DOCKER_CONTAINER_HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), content: oauthToken });

  const userScope = await readRegularFileText(path.join(agyConfigDir, 'credential-user-scope'), fsImpl);
  if (userScope !== null) copies.push({ target: path.posix.join(DOCKER_CONTAINER_HOME, '.config', 'antigravity', 'credential-user-scope'), content: userScope });

  const settings = await readRegularJson(path.join(agyDir, 'settings.json'), fsImpl);
  if (settings) {
    const sanitized = stripCapabilityKeys(settings);
    copies.push({ target: path.posix.join(DOCKER_CONTAINER_HOME, '.gemini', 'antigravity-cli', 'settings.json'), content: `${JSON.stringify(sanitized, null, 2)}\n` });
  }
  for (const key of ANTIGRAVITY_PROVIDER_ENV_KEYS) addEnvValue(envMap, key, env[key]);
  return { env: envMap, copies };
}

async function planXdgConfigProjection({ tool, env, homeDir, fsImpl }) {
  const app = tool === 'agent' ? 'link-assistant-agent' : 'opencode';
  const prefix = tool === 'agent' ? 'LINK_ASSISTANT_AGENT' : 'OPENCODE';
  const configHome = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  const targetDir = path.posix.join(DOCKER_CONTAINER_HOME, '.config', app);
  const copies = [];
  const envRefs = new Set(OPENCODE_AGENT_PROVIDER_ENV_KEYS);
  const envMap = Object.create(null);
  const configSources = [[path.join(configHome, app), targetDir]];
  if (env[`${prefix}_CONFIG_DIR`]) {
    const target = path.posix.join(targetDir, 'hive-provider-config');
    configSources.push([env[`${prefix}_CONFIG_DIR`], target]);
    addEnvValue(envMap, `${prefix}_CONFIG_DIR`, target);
  }

  for (const [source, destination] of configSources) {
    for (const fileName of ['config.json', 'opencode.json', 'opencode.jsonc']) {
      const target = path.posix.join(destination, fileName);
      const text = await readRegularFileText(path.join(source, fileName), fsImpl);
      if (!text?.trim()) continue;
      const parsed = parseConfigContent(text);
      if (!isPlainObject(parsed)) continue;
      const sanitized = stripCapabilityKeys(parsed);
      collectEnvRefsFromJson(sanitized, envRefs);
      copies.push({ target, content: `${JSON.stringify(sanitized, null, 2)}\n` });
    }
  }
  const explicitFile = env[`${prefix}_CONFIG`];
  const explicitConfig = explicitFile && (await readRegularFileText(explicitFile, fsImpl));
  if (explicitConfig?.trim()) {
    const target = path.posix.join(targetDir, 'hive-provider.jsonc');
    const sanitized = stripCapabilityKeys(parseConfigContent(explicitConfig));
    collectEnvRefsFromJson(sanitized, envRefs);
    copies.push({ target, content: `${JSON.stringify(sanitized, null, 2)}\n` });
    addEnvValue(envMap, `${prefix}_CONFIG`, target);
  }
  if (env[`${prefix}_CONFIG_CONTENT`]) {
    const sanitized = stripCapabilityKeys(parseConfigContent(env[`${prefix}_CONFIG_CONTENT`]));
    collectEnvRefsFromJson(sanitized, envRefs);
    addEnvValue(envMap, `${prefix}_CONFIG_CONTENT`, JSON.stringify(sanitized));
  }
  for (const key of envRefs) if (Object.hasOwn(env, key)) addEnvValue(envMap, key, env[key]);
  return { env: envMap, copies };
}

/**
 * Plan one-way provider configuration and env forwarding for a Docker task.
 * Returns `{ env, envNames, copies }` where `envNames` is passed to `$` as bare
 * `-e NAME`, `env` is merged into the child `spawn` environment, and `copies`
 * is streamed into the gated container via `docker exec -i`.
 */
export async function planToolProviderProjection({ tool = 'claude', env = process.env, homeDir = os.homedir(), useRouter = false, nativeAuth = null, fsImpl = fs } = {}) {
  if (useRouter) return { env: {}, envNames: [], copies: [] };
  const normalizedTool = String(tool || 'claude')
    .trim()
    .toLowerCase();
  let plan = { env: {}, copies: [] };
  if (normalizedTool === 'claude') plan = await planClaudeProjection({ env, homeDir, fsImpl });
  else if (normalizedTool === 'codex') plan = await planCodexProjection({ env, homeDir, fsImpl });
  else if (normalizedTool === 'gemini' || normalizedTool === 'qwen') plan = await planGeminiFamilyProjection({ tool: normalizedTool, env, homeDir, fsImpl, nativeAuth });
  else if (normalizedTool === 'antigravity') plan = await planAntigravityProjection({ env, homeDir, fsImpl });
  else if (normalizedTool === 'opencode' || normalizedTool === 'agent') plan = await planXdgConfigProjection({ tool: normalizedTool, env, homeDir, fsImpl });
  return { env: { ...plan.env }, envNames: Object.keys(plan.env), copies: plan.copies };
}

const installProjectedFile = `
  set -eu
  umask 077
  dir=$(dirname -- "$1")
  mkdir -p -- "$dir"
  staging=$(mktemp "$dir/.hive-projected.XXXXXX")
  trap 'rm -f -- "$staging"' EXIT
  cat > "$staging"
  mv -fT -- "$staging" "$1"
`;

/** Stream one projected file into the gated Docker container without exposing its bytes in argv. */
export async function copyDockerProjectedFile(container, { target, content }, env = process.env) {
  const child = spawn('docker', ['exec', '-i', container, 'sh', '-c', installProjectedFile, 'hive-projected-file', target], {
    env,
    stdio: ['pipe', 'ignore', 'ignore'],
    signal: AbortSignal.timeout(30_000),
  });
  try {
    const [[code]] = await Promise.all([once(child, 'close'), pipeline(Readable.from([content]), child.stdin)]);
    if (code === 0) return;
  } catch {
    // Docker may exit before reading the complete file. Keep the start gate closed.
  }
  throw new Error(`Docker could not install projected provider configuration at ${target}`);
}
