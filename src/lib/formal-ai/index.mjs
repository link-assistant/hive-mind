#!/usr/bin/env node

import { sanitizeTerminalText } from '../logging/sanitize/credential-sanitization-core.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { findFormalAiClient, loadFormalAiClientRegistry, prepareFormalAiRuntime } from './runtime.mjs';
import { SECRET_TOOL_ENV_NAMES } from '../github/auth/tool-env-gh-auth.mjs';
import { assertSupportedFormalAiVersion, parseFormalAiVersion, readFormalAiBinaryVersion } from './version.mjs';
import { FORMAL_AI_SUPPORTED_TOOLS, isFormalAiModel } from './model.mjs';

export { FORMAL_AI_SUPPORTED_TOOLS };

const execFileAsync = promisify(execFile);

export const DEFAULT_FORMAL_AI_PATH = 'formal-ai';

const SAFE_SHELL_WORD = /^[a-zA-Z0-9_\-./=,+@:]+$/;

const shellQuote = value => {
  const stringValue = String(value);
  if (SAFE_SHELL_WORD.test(stringValue)) return stringValue;
  return `'${stringValue.replaceAll("'", "'\\''")}'`;
};

export const normalizeFormalAiBaseUrl = value => {
  if (!value) return null;

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`HIVE_MIND_FORMAL_AI_BASE_URL must be a valid HTTP(S) URL`);
  }

  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('HIVE_MIND_FORMAL_AI_BASE_URL must be an HTTP(S) origin without credentials, a path, a query, or a fragment');
  }

  return parsed.origin;
};

export const resolveFormalAiPath = (env = process.env) => env.HIVE_MIND_FORMAL_AI_PATH?.trim() || DEFAULT_FORMAL_AI_PATH;

const formalAiClientTool = tool => (tool === 'antigravity' ? 'gemini' : tool);

const nativeInvocation = toolPath => ({
  command: toolPath,
  args: [],
  displayCommand: shellQuote(toolPath),
  formalAi: false,
  baseUrl: null,
  env: {},
  stop: null,
});

/**
 * Resolve how one Hive tool invocation reaches Formal AI (issue #2130).
 *
 * Hive Mind runs the *native* CLI and only injects the environment that points
 * it at a Formal AI server. The `formal-ai with <tool> <args…>` argv wrapper is
 * deliberately not used any more: it claims `--model`/`--verbose` for itself,
 * appends Hive Mind's flags after its own `--print`/`-p`/`exec`, and drops the
 * piped prompt whenever an argument contains workspace-effect vocabulary (Hive
 * Mind's `--disallowedTools … CronCreate …` always matched). See
 * ./runtime.mjs for the full analysis and the replacement.
 */
export const resolveFormalAiToolExecution = async ({ tool, model, toolPath, workdir, log = async () => {}, verbose = false, prepareOnly = false, env = process.env, deps = {} } = {}) => {
  if (!isFormalAiModel(model)) return nativeInvocation(toolPath);

  if (!FORMAL_AI_SUPPORTED_TOOLS.includes(tool)) {
    throw new Error(`Formal AI dispatch does not support Hive tool "${tool}"`);
  }

  // Validated here so a malformed override fails fast with a clear message.
  const configuredBaseUrl = normalizeFormalAiBaseUrl(env.HIVE_MIND_FORMAL_AI_BASE_URL);

  // `--dry-run` / `--only-prepare-command` must not start a server or write config.
  if (prepareOnly) {
    return { ...nativeInvocation(toolPath), formalAi: true, baseUrl: configuredBaseUrl, prepared: true };
  }

  const runtime = await (deps.prepareRuntimeImpl || prepareFormalAiRuntime)({
    tool: formalAiClientTool(tool),
    workdir,
    log,
    verbose,
    env,
  });

  return {
    command: toolPath,
    args: [],
    displayCommand: shellQuote(toolPath),
    formalAi: true,
    baseUrl: runtime.baseUrl,
    // A copy: callers pin CODEX_HOME and add capability variables per
    // iteration, and those edits must not leak into the cached runtime.
    // agy gives ADC priority over the Gemini key configured by Formal AI.
    env: { ...runtime.env, ...(tool === 'antigravity' ? { AGY_ADC_AUTH: 'false', GOOGLE_APPLICATION_CREDENTIALS: '' } : {}) },
    home: runtime.home,
    client: runtime.client,
    // Issue #2208: provenance names the backend that answered, and the local
    // wrapper under its own name — the two are not interchangeable.
    backend: runtime.backend,
    formalAiVersion: runtime.formalAiVersion,
    formalAiWrapperVersion: runtime.formalAiWrapperVersion,
    stop: runtime.stop,
  };
};

/**
 * Render `toolInvocation.env` as `export NAME=value; ` shell prefixes (issue #2130).
 *
 * Tools launched through `sh -lc` (codex, qwen) get a login shell that sources the
 * operator's `~/.profile`, which may still hold stale exports written by an earlier
 * `formal-ai with --global` run. Re-exporting inside the script makes this run's
 * values win regardless of what the profile sets.
 */
export const buildFormalAiEnvExports = env =>
  Object.entries(env || {})
    // Issue #2314: the command line is logged; a token reaches the tool through the process env only.
    .filter(([name]) => !SECRET_TOOL_ENV_NAMES.includes(name))
    .map(([name, value]) => `export ${name}=${shellQuote(value)}; `)
    .join('');

/**
 * `formal-ai --version` prints a line such as "formal-ai 0.317.0"; keep only the
 * version so the log records a value that can be compared against a release.
 */
export { parseFormalAiVersion };

/**
 * The wrapper's behaviour changes between releases — issue #2130's round-2
 * failures could not be pinned to a mechanism because no log recorded which
 * wrapper produced them. This shared reader remains non-throwing so connection
 * validation and runtime preparation can apply one actionable support policy.
 */
export const readFormalAiVersion = async ({ env = process.env, run = execFileAsync, timeoutMs = 30_000 } = {}) => {
  return readFormalAiBinaryVersion({ formalAiPath: resolveFormalAiPath(env), env, run, timeoutMs });
};

/**
 * Check that the Formal AI wrapper and the selected native CLI are both usable
 * without starting a model server or spending a model request.
 */
export const validateFormalAiToolConnection = async (tool, { env = process.env, run = execFileAsync, timeoutMs = 30_000 } = {}) => {
  const command = resolveFormalAiPath(env);
  const args = ['clients', '--format', 'json'];
  const formalAiVersion = await readFormalAiVersion({ env, run, timeoutMs });

  try {
    assertSupportedFormalAiVersion(formalAiVersion);
  } catch (error) {
    return { valid: false, command, args, formalAiVersion, error: error.message };
  }

  let clients;
  try {
    clients = await loadFormalAiClientRegistry({ formalAiPath: command, run, env, timeoutMs });
  } catch (error) {
    return {
      valid: false,
      command,
      args,
      formalAiVersion,
      error: sanitizeTerminalText(String(error?.stderr || '').trim() || error?.message || String(error)),
      code: error?.code,
    };
  }

  const client = findFormalAiClient(clients, formalAiClientTool(tool));
  if (!client) {
    return {
      valid: false,
      command,
      args,
      formalAiVersion,
      error: `Formal AI does not list a client configuration for "${tool}" (available: ${(clients || []).map(entry => entry.id).join(', ')})`,
    };
  }

  try {
    const binary = tool === 'antigravity' ? env.ANTIGRAVITY_PATH || 'agy' : tool;
    const result = await run(binary, ['--version'], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: timeoutMs });
    const version = result?.stdout?.trim();
    if (!version) throw new Error(`${binary} --version returned no version`);
    return {
      valid: true,
      command,
      args,
      client: client.id,
      protocol: client.default_protocol,
      formalAiVersion,
      version: sanitizeTerminalText(version),
    };
  } catch (error) {
    return {
      valid: false,
      command,
      args,
      formalAiVersion,
      error: sanitizeTerminalText(String(error?.stderr || '').trim() || error?.message || String(error)),
      code: error?.code,
    };
  }
};

/**
 * Vendor login remedies (`codex login`, `claude /login`, …) are wrong advice
 * when the model is served by Formal AI: the CLI never talks to the vendor, so
 * logging in changes nothing. Issue #2130's codex run printed
 * "❌ Codex authentication failed - 401 Unauthorized … 💡 Please run: codex
 * login" while the real cause was that the request went to `api.openai.com`
 * instead of the Formal AI endpoint.
 *
 * @param {object} params
 * @param {string} params.model - the model the run was launched with.
 * @param {string} params.vendorRemedy - the advice to keep for vendor models.
 * @returns {string[]} remedy lines, already indented for the error log.
 */
export const buildAuthRemedyLines = ({ model, vendorRemedy }) => {
  if (!isFormalAiModel(model)) return [`   💡 ${vendorRemedy}`];
  return ['   💡 This model is served by Formal AI, so a vendor login will not help.', '   💡 Check that `formal-ai serve --agent-mode` is reachable and that the generated client config is in effect (rerun with --verbose to see the endpoint and environment).'];
};

export const isPrepareOnly = argv => !!(argv?.dryRun || argv?.onlyPrepareCommand);

export const createPreparedToolResult = preparedCommand => ({
  success: true,
  preparedOnly: true,
  preparedCommand,
  sessionId: null,
  limitReached: false,
  errorDuringExecution: false,
});

export const logPreparedToolCommand = async ({ argv, fullCommand, log, formatAligned }) => {
  const options = { verbose: !isPrepareOnly(argv) };
  await log(`\n${formatAligned('📝', 'Raw command:', '')}`, options);
  await log(fullCommand, options);
  await log('', options);

  if (!isPrepareOnly(argv)) return null;

  await log('🧪 Command prepared; AI execution skipped.');
  return createPreparedToolResult(fullCommand);
};
