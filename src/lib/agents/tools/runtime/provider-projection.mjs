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
import { routedAgentEnv } from '../../codex/agent-limit.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { parseEnv, TextDecoder } from 'node:util';
import { parse as parseToml } from 'smol-toml';
import { resolveClaudeConfigDirectory } from '../../claude/paths.mjs';
import { CLAUDE_PROMPT_CACHE_DEFAULTS } from '../../claude/prompt-cache.mjs';
import { REQUIRED_CLAUDE_QUIET_ATTRIBUTION, REQUIRED_CLAUDE_QUIET_ENV, REQUIRED_CLAUDE_QUIET_PERMISSIONS, REQUIRED_CLAUDE_QUIET_SETTINGS } from '../../claude/quiet-config.mjs';
import { sanitizeCodexOperatorConfig } from '../../codex/capability-preflight.mjs';
import { DOCKER_CONTAINER_HOME } from '../../../docker/isolation/git-config.mjs';
import { parseConfigContent } from '../../../config/json-config.mjs';
import modelsDevProviderEnv from '../../../../models/provider-env.mjs';
import { detectOpenCodeV2, isOpenCodeV2, OPENCODE_CAPABILITY_FIELDS } from '../../opencode/task-config.mjs';

const VALID_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const MAX_PROJECTED_BYTES = 1024 * 1024;
const RESERVED_ENV_NAMES = new Set(['HOME', 'PATH', 'NODE_OPTIONS', 'RUST_LOG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'HIVE_MIND_CLAUDE_AUTH_IDENTITY', 'CODEX_HOME', 'CODEX_SQLITE_HOME', 'CODEX_AUTH_HOME', 'HIVE_MIND_CODEX_AUTH_IDENTITY', 'HIVE_MIND_CODEX_SPAWN_LIMIT', 'HIVE_MIND_CODEX_V2_THREAD_LIMIT', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'HIVE_MIND_USE_ROUTER', 'HIVE_MIND_ROUTER_TOKEN', 'HIVE_MIND_ROUTER_URL', 'HIVE_MIND_SHARED_TOOL_DATA', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES']);

const CLAUDE_PROVIDER_ENV_KEYS = new Set(['API_TIMEOUT_MS', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_SUBAGENT_MODEL']);
const CLAUDE_BEDROCK_ENV_KEYS = new Set(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'AWS_REGION', 'AWS_DEFAULT_REGION']);
const CLAUDE_VERTEX_ENV_KEYS = new Set(['GOOGLE_APPLICATION_CREDENTIALS', 'CLOUD_ML_REGION']);
const CLAUDE_FOUNDRY_ENV_KEYS = new Set(['AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_TENANT_ID']);
const GEMINI_PROVIDER_ENV_KEYS = ['GEMINI_API_KEY', 'GEMINI_MODEL', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_ACCESS_TOKEN', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_GCA', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION'];
const QWEN_PROVIDER_ENV_KEYS = ['QWEN_API_KEY', 'QWEN_BASE_URL', 'DASHSCOPE_API_KEY', 'DASHSCOPE_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL'];
const ANTIGRAVITY_PROVIDER_ENV_KEYS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'ANTIGRAVITY_API_KEY'];
const SHARED_OPENAI_PROVIDER_ENV_KEYS = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_ORGANIZATION', 'OPENAI_PROJECT'];
// The provider catalogue is a local snapshot of the env declarations in
// https://models.dev/api.json. Explicit provider.env and {env:...} references
// also work for private providers and ones added after the snapshot.
const OPENCODE_AGENT_PROVIDER_ENV_KEYS = [...modelsDevProviderEnv, 'OPENAI_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'GOOGLE_GEMINI_BASE_URL', 'ZAI_API_KEY', 'KILOCODE_API_KEY', 'AZURE_OPENAI_API_KEY', 'AWS_SESSION_TOKEN', 'AWS_DEFAULT_REGION'];

const CAPABILITY_KEYS_TO_STRIP = new Set(['plugins', 'plugin', 'marketplaces', 'enabledPlugins', 'extraKnownMarketplaces', 'extensions', 'skills', 'hooks', 'mcp', 'mcpServers', 'mcp_servers', 'instructions', 'contextFileName', 'outputStyle']);
const XDG_CAPABILITY_KEYS = ['agent', 'mode', 'command', 'default_agent'];

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isAllowedEnvName = name => typeof name === 'string' && VALID_ENV_NAME.test(name) && !RESERVED_ENV_NAMES.has(name);
const isProviderEnvName = name => isAllowedEnvName(name) && !/^(?:OPENCODE|LINK_ASSISTANT_AGENT)_(?:CONFIG(?:_CONTENT|_DIR)?|AUTH_CONTENT|DB|TEST_HOME)$/u.test(name);
const geminiFamilyConfigDir = (tool, env, homeDir) => (tool === 'gemini' ? path.join(env.GEMINI_CLI_HOME || homeDir, '.gemini') : path.join(homeDir, '.qwen'));
const xdgConfigNames = ['config.json', 'opencode.json', 'opencode.jsonc'];

// Only messages constructed without operator config values or paths may use
// this class. Launch diagnostics can appear in Telegram or a task report.
export class ToolProviderProjectionError extends Error {
  code = 'PROVIDER_CONFIG';
}

async function readRegularFileText(filePath, fsImpl = fs) {
  let handle;
  try {
    handle = await fsImpl.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size < 0 || info.size > MAX_PROJECTED_BYTES) throw new ToolProviderProjectionError('Expected a regular provider file of at most 1 MiB.');
      const buffer = Buffer.alloc(info.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > buffer.length - offset) throw new ToolProviderProjectionError('Invalid provider file read.');
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (offset !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw new ToolProviderProjectionError('Provider file changed during projection. Retry with stable settings.');
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, offset));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!handle && error?.code === 'ENOENT') return null;
    if (error instanceof ToolProviderProjectionError) throw error;
    const reason = ['EACCES', 'EPERM', 'ELOOP', 'ENOTDIR', 'EIO', 'EMFILE', 'ERR_ENCODING_INVALID_ENCODED_DATA'].includes(error?.code) ? error.code : 'read failed';
    throw new ToolProviderProjectionError(`Cannot read or close provider file (${reason}). Check access and encoding.`);
  }
}

function parseSettings(text, allowComments = true) {
  if (text === null) throw new ToolProviderProjectionError('The selected provider configuration is missing.');
  try {
    if (text.trim()) return parseConfigContent(text, { allowComments });
  } catch {
    // Never surface the parser's input in task diagnostics.
  }
  throw new ToolProviderProjectionError('Invalid provider configuration. Check object syntax and nesting.');
}

async function readRegularJson(filePath, fsImpl = fs) {
  const text = await readRegularFileText(filePath, fsImpl);
  return text === null ? null : parseSettings(text, false);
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
      if (isProviderEnvName(match[1])) out.add(match[1]);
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
  if (!credentials) throw new ToolProviderProjectionError(`${tool} application credentials could not be projected from GOOGLE_APPLICATION_CREDENTIALS.`);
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
  const codexHome = env.HIVE_MIND_PARENT_CODEX_HOME || env.CODEX_HOME || path.join(homeDir, '.codex');
  const copies = [];
  const envMap = Object.create(null);
  const envKeys = new Set(SHARED_OPENAI_PROVIDER_ENV_KEYS);

  const configText = await readRegularFileText(path.join(codexHome, 'config.toml'), fsImpl);
  if (configText !== null) {
    let parsed;
    try {
      parsed = parseToml(configText, { integersAsBigInt: 'asNeeded' });
    } catch {
      throw new ToolProviderProjectionError('Malformed Codex operator configuration');
    }
    if (isPlainObject(parsed.model_providers)) {
      for (const provider of Object.values(parsed.model_providers)) {
        if (isPlainObject(provider) && isAllowedEnvName(provider.env_key)) envKeys.add(provider.env_key);
      }
    }
    const sanitizedToml = sanitizeCodexOperatorConfig(configText);
    copies.push({ target: path.posix.join(DOCKER_CONTAINER_HOME, '.codex', 'config.toml'), content: sanitizedToml });
  }
  Object.assign(envMap, routedAgentEnv('', env));
  for (const key of envKeys) if (Object.hasOwn(env, key)) addEnvValue(envMap, key, env[key]);
  return { env: envMap, copies };
}

async function planGeminiFamilyProjection({ tool, env, homeDir, fsImpl, nativeAuth }) {
  const dirName = tool === 'qwen' ? '.qwen' : '.gemini';
  const baseDir = geminiFamilyConfigDir(tool, env, homeDir);
  const targetDir = path.posix.join(DOCKER_CONTAINER_HOME, dirName);
  const copies = [];
  const envMap = {};
  const providerKeys = new Set(tool === 'qwen' ? QWEN_PROVIDER_ENV_KEYS : GEMINI_PROVIDER_ENV_KEYS);

  const settings = await readRegularJson(path.join(baseDir, 'settings.json'), fsImpl);
  if (settings) {
    const sanitized = stripCapabilityKeys(settings);
    if (isPlainObject(sanitized.context)) {
      for (const key of ['fileName', 'includeDirectories', 'loadFromIncludeDirectories', 'loadMemoryFromIncludeDirectories']) delete sanitized.context[key];
    }
    if (tool === 'qwen' && isPlainObject(sanitized.modelProviders)) {
      for (const models of Object.values(sanitized.modelProviders)) {
        if (!Array.isArray(models)) continue;
        for (const model of models) if (isAllowedEnvName(model?.envKey)) providerKeys.add(model.envKey);
      }
    }
    copies.push({ target: path.posix.join(targetDir, 'settings.json'), content: `${JSON.stringify(sanitized, null, 2)}\n` });
  }
  const accountFiles = tool === 'gemini' ? ['oauth_creds.json', 'google_accounts.json'] : ['oauth_creds.json'];
  // Gemini permits native history and OAuth to select their stores independently.
  const fileNames = nativeAuth?.env?.GEMINI_AUTH_HOME ? ['installation_id'] : [...accountFiles, 'installation_id'];
  for (const fileName of fileNames) {
    const text = await readRegularFileText(path.join(baseDir, fileName), fsImpl);
    if (text !== null) copies.push({ target: path.posix.join(targetDir, fileName), content: text });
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

function xdgConfigLocations(tool, env, homeDir) {
  const app = tool === 'agent' ? 'link-assistant-agent' : 'opencode';
  const prefix = tool === 'agent' ? 'LINK_ASSISTANT_AGENT' : 'OPENCODE';
  const configHome = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return { app, prefix, globalDir: path.join(configHome, app), explicitFile: env[`${prefix}_CONFIG`], explicitDir: env[`${prefix}_CONFIG_DIR`], inline: env[`${prefix}_CONFIG_CONTENT`] };
}

// OpenCode 1.x loaded config.json below opencode.json. OpenCode 2.x accepts
// the same settings, but no longer discovers the old filename.
function mergeOpenCodeConfig(base, config) {
  const entries = Object.entries(config).map(([key, value]) => [key, isPlainObject(value) && Object.hasOwn(base, key) && isPlainObject(base[key]) ? mergeOpenCodeConfig(base[key], value) : value]);
  return { ...base, ...Object.fromEntries(entries) };
}

async function projectXdgProviderFiles(config, { sourceDir, targetDir, homeDir, fsImpl, copies, projectedFiles }) {
  async function rewrite(value) {
    if (typeof value === 'string') {
      let updated = value;
      for (const [reference, filename] of value.matchAll(/\{file:([^}]+)\}/gu)) {
        const source = filename.startsWith('~/') ? path.join(homeDir, filename.slice(2)) : path.resolve(sourceDir, filename);
        let target = projectedFiles.get(source);
        if (!target) {
          if (projectedFiles.size >= 16) throw new ToolProviderProjectionError('Too many provider credential files to project.');
          const content = await readRegularFileText(source, fsImpl);
          if (content === null) throw new ToolProviderProjectionError('A provider credential file could not be projected from the selected configuration.');
          target = path.posix.join(targetDir, 'hive-provider-files', String(projectedFiles.size));
          copies.push({ target, content });
          projectedFiles.set(source, target);
        }
        updated = updated.replace(reference, () => `{file:${target}}`);
      }
      return updated;
    }
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) value[index] = await rewrite(item);
    } else if (isPlainObject(value)) {
      for (const [key, nested] of Object.entries(value)) value[key] = await rewrite(nested);
    }
    return value;
  }

  for (const provider of Object.values(config.provider ?? {})) {
    if (isPlainObject(provider?.options)) await rewrite(provider.options);
  }
  for (const provider of Object.values(config.providers ?? {})) await rewrite(provider);
  if (isPlainObject(config.identities)) await rewrite(config.identities);
}

/** Use the native model selection when Hive Mind would otherwise supply its own default. */
export async function readConfiguredProviderModel(tool, { env = process.env, homeDir = os.homedir(), useRouter = false, fsImpl = fs, includeStandalonePin = false } = {}) {
  if (useRouter || /^(?:1|true)$/u.test(env.HIVE_MIND_USE_ROUTER)) return undefined;
  let model;
  if (tool === 'claude') {
    const { settingsEnv, operatorModel } = await readClaudeProviderSettings(resolveClaudeConfigDirectory(env, homeDir), env, fsImpl);
    model = settingsEnv.ANTHROPIC_MODEL || operatorModel;
  } else if (tool === 'codex') {
    const config = await readRegularFileText(path.join(env.CODEX_HOME || path.join(homeDir, '.codex'), 'config.toml'), fsImpl);
    try {
      if (config) {
        // A standalone pin can be generated by Codex. Only consider it as
        // a fallback checked against the live catalogue, never as a request.
        const { model_provider: provider, model_providers: providers, model: selected } = parseToml(config, { integersAsBigInt: 'asNeeded' });
        if (includeStandalonePin || (typeof provider === 'string' && provider.trim() && Object.hasOwn(providers ?? {}, provider))) model = selected;
      }
    } catch {
      throw new ToolProviderProjectionError('Malformed Codex operator configuration');
    }
  } else if (tool === 'gemini' || tool === 'qwen') {
    const directory = geminiFamilyConfigDir(tool, env, homeDir);
    const settings = await readRegularJson(path.join(directory, 'settings.json'), fsImpl);
    const dotEnvFile = await readRegularFileText(path.join(directory, '.env'), fsImpl);
    const dotEnv = dotEnvFile ? parseEnv(dotEnvFile) : {};
    const modelKey = tool === 'gemini' ? 'GEMINI_MODEL' : 'OPENAI_MODEL';
    const envModel = env[modelKey] ?? dotEnv[modelKey];
    model = tool === 'gemini' ? envModel || settings?.model?.name : settings?.model?.name || envModel;
  } else if (tool === 'opencode' || tool === 'agent') {
    const { globalDir, explicitFile, explicitDir, inline } = xdgConfigLocations(tool, env, homeDir);
    const alternateOpenCodeGlobal = tool === 'opencode' && explicitDir && (await detectOpenCodeV2('opencode', env));
    const filenames = xdgConfigNames.map(name => path.join(alternateOpenCodeGlobal ? explicitDir : globalDir, name));
    if (explicitFile) filenames.push(explicitFile);
    if (explicitDir && !alternateOpenCodeGlobal) filenames.push(...xdgConfigNames.slice(1).map(name => path.join(explicitDir, name)));
    const sources = await Promise.all(
      filenames.map(async file => {
        const text = await readRegularFileText(file, fsImpl);
        if (file === explicitFile && text === null) throw new ToolProviderProjectionError('The selected provider configuration is missing.');
        return text;
      })
    );
    if (inline) sources.push(inline);
    for (const source of sources) {
      if (source === null) continue;
      const config = parseSettings(source);
      if (typeof config?.model === 'string') model = config.model;
      else if (tool === 'opencode' && typeof config?.model?.providerID === 'string' && typeof config.model.model === 'string') {
        const { providerID, model: name, variant } = config.model;
        model = `${providerID}/${name}${typeof variant === 'string' && variant ? `#${variant}` : ''}`;
      }
    }
  }
  // The supported CLIs accept identifiers as command arguments, including
  // provider-qualified OpenCode model names and Claude's long-context suffix.
  const nativeModelPattern = tool === 'opencode' ? /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*(?:#[A-Za-z0-9._+-]+)?$/u : /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*(?:\[1m\])?$/iu;
  return typeof model === 'string' && nativeModelPattern.test(model) ? model : undefined;
}

async function planXdgConfigProjection({ tool, env, homeDir, fsImpl }) {
  if (tool === 'opencode' && env.OPENCODE_AUTH_CONTENT) {
    // OpenCode 1.x uses the entire environment snapshot as the base for writes
    // to shared auth.json. Keep unrelated credentials safe from replacement.
    throw new ToolProviderProjectionError('OPENCODE_AUTH_CONTENT can replace shared OpenCode credentials on 1.x. Use opencode auth login or provider settings with an API key environment variable.');
  }
  const { app, prefix, globalDir, explicitFile, explicitDir, inline } = xdgConfigLocations(tool, env, homeDir);
  const targetDir = path.posix.join(DOCKER_CONTAINER_HOME, '.config', app);
  const copies = [];
  const envRefs = new Set(OPENCODE_AGENT_PROVIDER_ENV_KEYS);
  const envMap = Object.create(null);
  const projectedFiles = new Map();
  const nativeOpenCodeConfig = tool === 'opencode' && isOpenCodeV2(env.HIVE_MIND_OPENCODE_VERSION);
  const sanitizeConfig = async (parsed, sourceDir) => {
    if (!isPlainObject(parsed)) return {};
    const sanitized = stripCapabilityKeys(parsed);
    for (const key of XDG_CAPABILITY_KEYS) delete sanitized[key];
    if (tool === 'opencode') {
      for (const key of Object.keys(OPENCODE_CAPABILITY_FIELDS)) delete sanitized[key];
      if (isPlainObject(sanitized.identities)) {
        // OIDC can use the native credential store. Command identities would
        // execute an operator's global program in a task.
        sanitized.identities = Object.fromEntries(Object.entries(sanitized.identities).filter(([, identity]) => identity?.type === 'oidc'));
      }
    }
    collectEnvRefsFromJson(sanitized, envRefs);
    for (const provider of [...Object.values(sanitized.provider ?? {}), ...Object.values(sanitized.providers ?? {})]) {
      if (Array.isArray(provider?.env)) for (const name of provider.env) if (isProviderEnvName(name)) envRefs.add(name);
    }
    if (sourceDir) await projectXdgProviderFiles(sanitized, { sourceDir, targetDir, homeDir, fsImpl, copies, projectedFiles });
    return sanitized;
  };
  const configSources = nativeOpenCodeConfig && explicitDir ? [] : [[globalDir, targetDir]];
  if (explicitDir) {
    const target = path.posix.join(targetDir, 'hive-provider-config');
    configSources.push([explicitDir, target]);
    addEnvValue(envMap, `${prefix}_CONFIG_DIR`, target);
  }

  for (const [source, destination] of configSources) {
    let legacyConfig;
    for (const fileName of xdgConfigNames) {
      const target = path.posix.join(destination, fileName);
      const text = await readRegularFileText(path.join(source, fileName), fsImpl);
      let parsed = text === null ? null : parseSettings(text);
      // The task image may run a different OpenCode version from the root.
      // Both versions read opencode.json, so fold the old file in for either.
      if (tool === 'opencode' && fileName === 'config.json') {
        if (isPlainObject(parsed)) legacyConfig = parsed;
        continue;
      }
      if (legacyConfig && fileName === 'opencode.json') parsed = mergeOpenCodeConfig(legacyConfig, isPlainObject(parsed) ? parsed : {});
      if (!isPlainObject(parsed)) continue;
      const sanitized = await sanitizeConfig(parsed, source);
      copies.push({ target, content: `${JSON.stringify(sanitized, null, 2)}\n` });
    }
  }
  const explicitConfig = explicitFile && (await readRegularFileText(explicitFile, fsImpl));
  if (explicitFile) {
    const target = path.posix.join(targetDir, 'hive-provider.jsonc');
    const sanitized = await sanitizeConfig(parseSettings(explicitConfig), path.dirname(explicitFile));
    copies.push({ target, content: `${JSON.stringify(sanitized, null, 2)}\n` });
    addEnvValue(envMap, `${prefix}_CONFIG`, target);
  }
  if (inline) {
    const sanitized = await sanitizeConfig(parseSettings(inline), tool === 'opencode' ? homeDir : null);
    addEnvValue(envMap, `${prefix}_CONFIG_CONTENT`, JSON.stringify(sanitized));
  }
  for (const key of envRefs) if (Object.hasOwn(env, key)) addEnvValue(envMap, key, env[key]);
  await projectGoogleApplicationCredentials(envMap, copies, targetDir, tool === 'opencode' ? 'OpenCode' : 'Agent', fsImpl);
  return { env: envMap, copies };
}

/**
 * Plan one-way provider configuration and env forwarding for a Docker task.
 * Returns `{ env, envNames, copies }` where `envNames` is passed to `$` as bare
 * `-e NAME`, `env` is merged into the child `spawn` environment, and `copies`
 * is streamed into the gated container via `docker exec -i`.
 */
export async function planToolProviderProjection({ tool = 'claude', env = process.env, homeDir = os.homedir(), useRouter = false, nativeAuth = null, fsImpl = fs } = {}) {
  const normalizedTool = String(tool || 'claude')
    .trim()
    .toLowerCase();
  if (useRouter) {
    const overrides = normalizedTool === 'codex' ? routedAgentEnv(await readRegularFileText(path.join(env.HIVE_MIND_PARENT_CODEX_HOME || env.CODEX_HOME || path.join(homeDir, '.codex'), 'config.toml'), fsImpl), env) : {};
    return { env: overrides, envNames: Object.keys(overrides), copies: [] };
  }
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
  test "$(wc -c < "$staging")" -eq "$2" || exit 74
  mv -fT -- "$staging" "$1"
  sha256sum < "$1"
`;

/** Stream one projected file into the gated Docker container without exposing its bytes in argv. */
export async function copyDockerProjectedFile(container, { target, content }, env = process.env) {
  const child = spawn('docker', ['exec', '-i', container, 'sh', '-c', installProjectedFile, 'hive-projected-file', target, String(Buffer.byteLength(content))], {
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    signal: AbortSignal.timeout(30_000),
  });
  // Docker may exit before draining stdin. Prefer its exit over a secondary
  // broken pipe, and never include the destination or file content in errors.
  // Compare only in memory. Neither bytes nor a credential fingerprint
  // should appear in Docker arguments, error messages or task logs.
  const expected = createHash('sha256').update(content).digest('hex') + '  -\n';
  const verify = async () => {
    let receipt = '';
    for await (const chunk of child.stdout) {
      if (receipt.length <= expected.length) receipt += chunk.toString('utf8', 0, expected.length + 1);
    }
    return receipt === expected;
  };
  const [exit, input, readback] = await Promise.allSettled([once(child, 'close'), pipeline(Readable.from([content]), child.stdin), verify()]);
  if (exit.status === 'rejected') throw exit.reason;
  const [code] = exit.value;
  if (code !== 0) throw Object.assign(new Error('Docker could not install projected provider configuration'), { code: Number.isInteger(code) ? `DOCKER_EXIT_${code}` : 'PROVIDER_CONFIG' });
  if (input.status === 'rejected') throw input.reason;
  if (readback.status !== 'fulfilled' || !readback.value) throw new ToolProviderProjectionError('Docker provider file readback did not match. Keep the task stopped.');
}
