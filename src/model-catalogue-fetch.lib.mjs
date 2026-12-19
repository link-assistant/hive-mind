/**
 * The token-free readers behind the live model catalogue (issue #2202, R2/R7/R8).
 *
 * One function per source in `MODEL_CATALOGUE_SOURCES`, each returning the same
 * envelope so the orchestrator in ./model-catalogue.lib.mjs never has to know
 * which one it called:
 *
 *   { status, models: [{ id, label, … }], meta: {}, error: string|null }
 *
 * `status` is `ok`, `skipped` (the source does not apply here — no credential,
 * no router, no binary) or `error` (it applied and failed). The distinction
 * matters to the caller: `skipped` is normal, `error` is worth showing.
 *
 * Every network call goes through `assertTokenFreeUrl`, so a URL that would run
 * a model throws before a socket is opened rather than after a bill is incurred.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2202
 */

import { fetchJsonWithRetry, fetchWithRetry, retryNetwork } from './network-retry.lib.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { ANTIGRAVITY_HEADLESS_ENV } from './antigravity-runtime.lib.mjs';
import { sanitizeCredentialText } from './credential-sanitization-core.lib.mjs';
import { modelProviderId } from './model-info.lib.mjs';
import { assertTokenFreeUrl } from './model-catalogue-sources.lib.mjs';
import { normalizeCodexReasoningCapabilities, normalizeReasoningCapabilities } from './model-reasoning.lib.mjs';
import { getInternalRouterBaseUrl, ROUTER_SIDECAR_CONTAINER_NAME } from './router-isolation.lib.mjs';
import { buildRouterCatalogueEndpoints, ROUTER_TOOL_SERVICE } from './router-routes.lib.mjs';
import { selectedCodexAuthHome } from './codex-canonical-auth.lib.mjs';
import { verifyNativeCodexCommand } from './native-codex-command.lib.mjs';
import { QWEN_PRESETS, readGeminiModelIds, readQwenModelIds } from './public-model-inventories.lib.mjs';
import { AGENT_PROVIDER_MODEL_OVERLAYS } from './agent-model-overlay.lib.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_CATALOGUE_TIMEOUT_MS = 20_000;

const ok = (models, meta = {}) => ({ status: 'ok', models, meta, error: null });
const skipped = reason => ({ status: 'skipped', models: [], meta: {}, error: reason });
const failed = error => ({ status: 'error', models: [], meta: {}, error: String(error?.message ?? error) });

/** Read the tab-separated listing from agy models without starting a conversation. */
export const fetchAntigravityCatalogue = async ({ env = process.env, run = execFileAsync } = {}) => {
  const command = env.ANTIGRAVITY_PATH || 'agy';
  const args = env.GEMINI_API_KEY ? ['--settings', '{"modelProvider":"gemini"}', 'models'] : ['models'];
  try {
    const { stdout } = await run(command, args, { env: { ...env, ...ANTIGRAVITY_HEADLESS_ENV }, encoding: 'utf8', timeout: DEFAULT_CATALOGUE_TIMEOUT_MS });
    const models = String(stdout)
      .split(/\r?\n/)
      .flatMap(line => {
        const match = line.match(/^([\w./-]+)\t(.+)$/u);
        return match ? [{ id: match[1], label: match[2].trim() }] : [];
      });
    return models.length ? ok(models) : failed('agy models did not return a tab-separated model list');
  } catch (error) {
    if (error.code === 'ENOENT') return skipped('agy is not installed');
    const detail = `${error.stdout ?? ''}\n${error.stderr ?? ''}`.trim();
    if (/sign in|authentication required/i.test(detail)) return skipped('agy requires Google sign-in or a Gemini API key to list models');
    return failed(sanitizeCredentialText(detail || 'agy models failed'));
  }
};

// Keep only typed catalogue data, never provider configuration or prompts.
function modelFeatures(entry) {
  const fields = {};
  const limits = {
    contextWindow: entry?.context_window ?? entry?.max_input_tokens ?? entry?.context_length ?? entry?.limit?.context,
    maxContextWindow: entry?.max_context_window,
    maxOutput: entry?.max_tokens ?? entry?.top_provider?.max_completion_tokens ?? entry?.limit?.output,
  };
  for (const [key, value] of Object.entries(limits)) {
    if (Number.isSafeInteger(value) && value > 0) fields[key] = value;
  }
  const inputs = entry?.input_modalities ?? entry?.modalities?.input ?? entry?.architecture?.input_modalities;
  const tiers = entry?.service_tiers;
  const names = values => values.filter(value => typeof value === 'string' && /^[a-z0-9_-]+$/iu.test(value));
  if (Array.isArray(inputs)) fields.inputModalities = names(inputs);
  if (Array.isArray(tiers)) fields.serviceTiers = names(tiers.map(tier => tier?.id ?? tier));
  const parameters = Array.isArray(entry?.supported_parameters) ? entry.supported_parameters : null;
  const flags = {
    tools: entry?.capabilities?.tools?.supported ?? parameters?.includes('tools'),
    reasoning: entry?.capabilities?.reasoning?.supported ?? parameters?.includes('reasoning'),
    parallelToolCalls: entry?.supports_parallel_tool_calls,
    search: entry?.supports_search_tool,
  };
  for (const [key, value] of Object.entries(flags)) {
    if (typeof value === 'boolean') fields[key] = value;
  }
  return fields;
}

/**
 * Reduce a provider's listing response to `{ id, label, … }` records.
 *
 * The shapes differ enough that sniffing them at the merge would be guesswork,
 * so the shape is declared by the caller — for the router it comes from the
 * route table, which already records one per catalogue endpoint.
 */
export const normalizeCataloguePayload = ({ shape, payload } = {}) => {
  if (!payload || typeof payload !== 'object') return [];
  if (shape === 'gemini') {
    const entries = Array.isArray(payload.models) ? payload.models : [];
    return entries
      .map(entry => ({
        id: String(entry?.name ?? '').replace(/^models\//, ''),
        label: entry?.displayName ?? null,
        contextWindow: entry?.inputTokenLimit ?? null,
        maxOutput: entry?.outputTokenLimit ?? null,
      }))
      .filter(entry => entry.id);
  }
  if (shape === 'codex-cli' || shape === 'codex-provider') {
    // Only the stock CLI's picker omits documented API-only effort levels.
    const normalizeEfforts = shape === 'codex-cli' ? normalizeCodexReasoningCapabilities : normalizeReasoningCapabilities;
    const entries = Array.isArray(payload.models) ? payload.models : [];
    return entries
      .map(entry => ({
        id: String(entry?.slug ?? ''),
        label: entry?.display_name ?? null,
        visibility: entry?.visibility ?? null,
        supportedInApi: entry?.supported_in_api ?? null,
        ...normalizeEfforts(entry),
        ...modelFeatures(entry),
      }))
      .filter(entry => entry.id);
  }
  // `anthropic` and `openai` both answer `{ data: [ { id, … } ] }`; they differ
  // only in the optional fields, which are carried through as-is.
  const entries = Array.isArray(payload.data) ? payload.data : [];
  return entries
    .map(entry => ({
      id: String(entry?.id ?? ''),
      label: entry?.display_name ?? null,
      createdAt: entry?.created_at ?? (typeof entry?.created === 'number' ? new Date(entry.created * 1000).toISOString() : null),
      ownedBy: entry?.owned_by ?? null,
      ...normalizeReasoningCapabilities(entry),
      ...modelFeatures(entry),
      ...(entry?.visibility === 'hide' && { visibility: 'hide' }),
    }))
    .filter(entry => entry.id);
};

/**
 * The router's own health signal, carried alongside the models.
 *
 * The router's listing response is a superset of OpenAI's: it adds
 * `using_fallback`, `degraded_providers`, `degraded_reasons` and
 * `healthy_providers`. That is exactly what R5 asks `/models` to surface — "we
 * should see which models are loaded live" — so it is preserved rather than
 * normalised away.
 */
export const extractRouterCatalogueMeta = payload => ({
  usingFallback: payload?.using_fallback ?? null,
  degradedProviders: Array.isArray(payload?.degraded_providers) ? payload.degraded_providers : [],
  degradedReasons: payload?.degraded_reasons ?? null,
  healthyProviders: Array.isArray(payload?.healthy_providers) ? payload.healthy_providers : [],
});

/**
 * Fetch a JSON document with the billable-URL guard in front of it.
 *
 * `fetchImpl` is injected rather than closed over so tests can drive every
 * branch without a network, following the pattern the rest of the repository
 * already uses.
 */
export const fetchJsonCatalogue = async (url, { sourceId = 'unknown', headers = {}, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_CATALOGUE_TIMEOUT_MS } = {}) => {
  assertTokenFreeUrl(url, sourceId);
  if (typeof fetchImpl !== 'function') throw new Error('No fetch implementation available');
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const { response, data } = await fetchJsonWithRetry(url, { headers, signal: controller?.signal }, { fetchImpl });
    if (!response?.ok) throw new Error(`HTTP ${response?.status ?? '?'} from ${url}`);
    return data;
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * Read the router's live catalogue.
 *
 * Two paths, because the sidecar Hive Mind starts publishes no port (see the
 * `No -p` note in src/router-sidecar.lib.mjs): an operator-run router is fetched
 * over the network, while the local sidecar is read from *inside* the container
 * with `bun`, the same client `checkRouterSidecarHealth` uses for the same
 * reason — the router's image ships no curl.
 *
 * A token is required either way. For the sidecar the caller supplies one it
 * already leased, so `/models` mints nothing on its own.
 */
export const fetchRouterCatalogue = async ({ baseUrl, dialect, token = null, tool = null, containerName = ROUTER_SIDECAR_CONTAINER_NAME, transport = 'exec', fetchImpl = globalThis.fetch, run = execFileAsync, timeoutMs = DEFAULT_CATALOGUE_TIMEOUT_MS } = {}) => {
  if (!baseUrl || !dialect) return skipped('router is not configured');
  const endpoints = buildRouterCatalogueEndpoints({ baseUrl, dialect });
  if (endpoints.length === 0) return skipped('this router dialect exposes no catalogue route');
  if (!token) return skipped('no router token available');

  // On the canonical dialect there is one catalogue per service, so asking about
  // one tool should not fan out across all five. The legacy Codex subscription
  // catalogue requires the client-specific path and a matching signed client.
  const service = tool ? ROUTER_TOOL_SERVICE[String(tool).toLowerCase()] : null;
  const wanted = service ? endpoints.filter(endpoint => endpoint.service === service) : [];
  const selected = wanted.length > 0 ? wanted : endpoints.filter(endpoint => !endpoint.toolOnly);

  const models = [];
  const meta = { endpoints: [], usingFallback: null, degradedProviders: [], healthyProviders: [] };
  const errors = [];
  for (const endpoint of selected) {
    assertTokenFreeUrl(endpoint.url, 'router');
    try {
      const clientHeaders = endpoint.service === 'codex' ? { 'x-link-assistant-client': 'codex' } : {};
      const payload = transport === 'http' ? await fetchJsonCatalogue(endpoint.url, { sourceId: 'router', headers: { ...clientHeaders, Authorization: `Bearer ${token}` }, fetchImpl, timeoutMs }) : await fetchRouterCatalogueViaExec({ url: endpoint.url, token, clientHeaders, containerName, run, timeoutMs });
      const entries = normalizeCataloguePayload({ shape: endpoint.shape, payload });
      for (const entry of entries) models.push({ ...entry, service: endpoint.service });
      const endpointMeta = extractRouterCatalogueMeta(payload);
      meta.endpoints.push({ service: endpoint.service, url: endpoint.url, count: entries.length, ...endpointMeta });
      if (endpointMeta.usingFallback) meta.usingFallback = true;
      meta.degradedProviders.push(...endpointMeta.degradedProviders);
      meta.healthyProviders.push(...endpointMeta.healthyProviders);
    } catch (error) {
      errors.push(`${endpoint.service}: ${error?.message ?? error}`);
    }
  }

  if (models.length === 0 && errors.length > 0) return failed(errors.join('; '));
  meta.degradedProviders = [...new Set(meta.degradedProviders)];
  meta.healthyProviders = [...new Set(meta.healthyProviders)];
  if (service === 'codex' && models.length === 0) {
    return { ...failed('The router returned no accessible Codex models. Check the router token’s Codex client binding and the provider’s credential health.'), meta };
  }
  if (errors.length > 0) meta.partialErrors = errors;
  return ok(models, meta);
};

/**
 * Read one catalogue endpoint from inside the sidecar.
 *
 * TLS verification is disabled for this call for the same reason the health
 * probe disables it. The network alias resolves to the sidecar’s own listening
 * interface from inside the container.
 */
export const fetchRouterCatalogueViaExec = async ({ url, token, clientHeaders = {}, containerName = ROUTER_SIDECAR_CONTAINER_NAME, run = execFileAsync, timeoutMs = DEFAULT_CATALOGUE_TIMEOUT_MS } = {}) => {
  assertTokenFreeUrl(url, 'router');
  const sidecarUrl = String(url).replace(/^https?:\/\/[^/]+/, getInternalRouterBaseUrl());
  assertTokenFreeUrl(sidecarUrl, 'router');
  const script = `fetch(${JSON.stringify(sidecarUrl)},{headers:{...${JSON.stringify(clientHeaders)},Authorization:"Bearer "+process.env.ROUTER_CATALOGUE_TOKEN}}).then(r=>r.ok?r.text():Promise.reject(new Error("HTTP "+r.status))).then(t=>{process.stdout.write(t)}).catch(e=>{process.stderr.write(String(e&&e.message||e));process.exit(1)})`;
  try {
    const { stdout } = await retryNetwork(remaining => run('docker', ['exec', '--env', 'NODE_TLS_REJECT_UNAUTHORIZED=0', '--env', `ROUTER_CATALOGUE_TOKEN=${token}`, containerName, 'bun', '-e', script], { encoding: 'utf8', timeout: remaining, maxBuffer: 10 * 1024 * 1024 }), { timeoutMs });
    return JSON.parse(stdout);
  } catch (error) {
    // Node builds a failed `execFile`'s message as "Command failed: <argv…>",
    // and this argv carries the leased router token. That message would travel
    // straight into the source footer `/models` prints and into
    // `hive-models --json`. So the failure is re-raised from the parts that are
    // safe to show, and anything left is scrubbed of the token as well — docker
    // itself sometimes echoes the environment back in its own error text.
    //
    // The cause is the caught error, but scrubbed first and in place: its
    // message *and* its stack (which repeats the message) hold the argv, and a
    // cause is printed in full by Node's default handler and by util.inspect.
    scrubRouterToken(error, token);
    throw new Error(redactRouterToken(describeExecFailure(error, containerName), token), { cause: error });
  }
};

/** A failed `docker exec` described without repeating the command line. */
const describeExecFailure = (error, containerName) => {
  const detail = String(error?.stderr || '')
    .trim()
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join(' ');
  if (detail) return `docker exec into ${containerName} failed: ${detail}`;
  if (error?.code === 'ENOENT') return 'docker is not installed';
  return `docker exec into ${containerName} failed (${error?.code ?? error?.signal ?? 'unknown error'})`;
};

/**
 * Scrub a leased token out of a caught error, in place.
 *
 * Node puts the whole argv in `message`, repeats it in `stack`, and `exec`-style
 * failures also carry it in `cmd`. Every string the error owns is rewritten, so
 * attaching it as a `cause` cannot resurrect the secret somewhere downstream.
 */
const scrubRouterToken = (error, token) => {
  if (!error || typeof error !== 'object') return error;
  for (const key of ['message', 'stack', 'cmd', 'stdout', 'stderr']) {
    const value = error[key];
    if (typeof value !== 'string') continue;
    const redacted = redactRouterToken(value, token);
    if (redacted !== value) {
      try {
        error[key] = redacted;
      } catch {
        // A frozen error cannot be scrubbed; the caller still only surfaces the
        // description built above, which never quotes the command line.
      }
    }
  }
  return error;
};

/**
 * Replace a leased token wherever it survived into text meant for a human:
 * verbatim and encoded (base64, hex, percent), by the shared
 * @link-foundation/sensitive-data-sanitizer known-secret matcher (#3739/#3740).
 */
const redactRouterToken = (text, token) => {
  const secret = String(token || '');
  if (secret.length < 8) return text;
  return sanitizeCredentialText(String(text), { includeEnvironmentCredentials: false, knownTokens: [secret], knownOnly: true });
};

/**
 * Read the installed Codex CLI's compiled catalogue.
 *
 * No network, no account, no cost — the binary answers from what it was built
 * with, which is also precisely the set it will accept as `--model`.
 */
export const fetchCodexCliCatalogue = async ({ run = execFileAsync, timeoutMs = DEFAULT_CATALOGUE_TIMEOUT_MS, binary = 'codex', env = process.env } = {}) => {
  try {
    // Compiled metadata remains usable without account credentials, but an
    // explicitly selected native contract must never execute an unchecked CLI.
    const command = selectedCodexAuthHome(env) ? (await verifyNativeCodexCommand({ command: binary, searchPath: env.PATH })).entrypoint : binary;
    const { stdout } = await run(command, ['debug', 'models', '--bundled'], { env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 });
    const payload = JSON.parse(stdout);
    return ok(normalizeCataloguePayload({ shape: 'codex-cli', payload }), { binary });
  } catch (error) {
    if (error?.code === 'ENOENT') return skipped('codex CLI is not installed');
    return failed(error);
  }
};

/** Anthropic's listing endpoint, paginated with `after_id` and never metered. */
export const fetchAnthropicCatalogue = async ({ env = process.env, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_CATALOGUE_TIMEOUT_MS, baseUrl = 'https://api.anthropic.com', maxPages = 5 } = {}) => {
  const apiKey = String(env?.ANTHROPIC_API_KEY || '').trim();
  if (!apiKey) return skipped('ANTHROPIC_API_KEY is not set');
  const headers = { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
  const models = [];
  let afterId = null;
  try {
    for (let page = 0; page < maxPages; page += 1) {
      const url = `${baseUrl.replace(/\/$/, '')}/v1/models?limit=100${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ''}`;
      const payload = await fetchJsonCatalogue(url, { sourceId: 'anthropic-api', headers, fetchImpl, timeoutMs });
      models.push(...normalizeCataloguePayload({ shape: 'anthropic', payload }));
      if (!payload?.has_more || !payload?.last_id) break;
      afterId = payload.last_id;
    }
    return ok(models, { baseUrl });
  } catch (error) {
    return failed(error);
  }
};

/** OpenAI's listing endpoint. Same reasoning as Anthropic's, single page. */
export const fetchOpenAiCatalogue = async ({ env = process.env, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_CATALOGUE_TIMEOUT_MS, baseUrl = 'https://api.openai.com' } = {}) => {
  const apiKey = String(env?.OPENAI_API_KEY || '').trim();
  if (!apiKey) return skipped('OPENAI_API_KEY is not set');
  try {
    const payload = await fetchJsonCatalogue(`${baseUrl.replace(/\/$/, '')}/v1/models`, { sourceId: 'openai-api', headers: { Authorization: `Bearer ${apiKey}` }, fetchImpl, timeoutMs });
    return ok(normalizeCataloguePayload({ shape: 'openai', payload }), { baseUrl });
  } catch (error) {
    return failed(error);
  }
};

/** Public provider inventory. Availability can still depend on the caller's account. */
export async function fetchPublicProviderCatalogue({ sourceId, fetchImpl = globalThis.fetch } = {}) {
  const zen = sourceId === 'opencode-zen';
  const url = zen ? 'https://opencode.ai/zen/v1/models' : 'https://api.kilo.ai/api/gateway/models';
  try {
    const payload = await fetchJsonCatalogue(url, { sourceId, fetchImpl });
    if (!Array.isArray(payload?.data) || !payload.data.length) throw new Error('Public provider catalogue is empty.');
    const byId = new Map(Object.entries(AGENT_PROVIDER_MODEL_OVERLAYS).map(([name, model]) => [model.id, name]));
    const models = payload.data.flatMap(entry => {
      if (typeof entry?.id !== 'string' || !entry.id) return [];
      const id = zen ? `opencode/${entry.id}` : (byId.get(entry.id) ?? `kilo/${entry.id}`);
      return [{ id, label: entry.name ?? null, updatedAt: entry.last_updated ?? null, ...modelFeatures(entry), ...normalizeReasoningCapabilities(entry) }];
    });
    return ok(models, { url });
  } catch (error) {
    return failed(error);
  }
}

/** Read the catalogue from the release that supplied the installed executable. */
export async function fetchPublishedCliCatalogue({ tool, env = process.env, run = execFileAsync, fetchImpl = globalThis.fetch } = {}) {
  try {
    const nativeGemini = tool === 'gemini' && (env.GEMINI_AUTH_HOME !== undefined || env.GEMINI_HISTORY_HOME !== undefined);
    const versionProbe = nativeGemini ? (await import('./native-gemini-command.lib.mjs')).verifyNativeGeminiCommand : null;
    const executable = versionProbe ? (await versionProbe({ searchPath: env.PATH })).entrypoint : tool;
    const { stdout } = await run(executable, ['--version'], { env, encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 });
    const version = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(stdout.trim()) ? stdout.trim() : null;
    if (!version) throw new Error(`The installed ${tool} CLI did not report a release version.`);
    const text = async url => {
      return fetchWithRetry(
        assertTokenFreeUrl(url, `${tool}-cli`),
        { signal: AbortSignal.timeout(10_000) },
        {
          fetchImpl,
          read: response => {
            if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
            return response.text();
          },
        }
      );
    };
    const raw = 'https://raw.githubusercontent.com';
    const ids = tool === 'gemini' ? readGeminiModelIds(await text(`${raw}/google-gemini/gemini-cli/v${version}/packages/core/src/config/models.ts`)) : readQwenModelIds(await Promise.all(QWEN_PRESETS.map(preset => text(`${raw}/QwenLM/qwen-code/v${version}/packages/core/src/providers/presets/${preset}.ts`))));
    return ok(
      ids.map(id => ({ id, label: null })),
      { version }
    );
  } catch (error) {
    if (error?.code === 'ENOENT') return skipped(`${tool} CLI is not installed`);
    return failed(error);
  }
}

/**
 * models.dev, the R8 fallback — metadata only.
 *
 * Returned as a flat map from bare model id to specification, so the merge can
 * annotate a model without models.dev ever being able to claim one is available:
 * it aggregates published specifications and knows nothing about this account.
 */
export const fetchModelsDevMetadata = async ({ fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_CATALOGUE_TIMEOUT_MS, url = 'https://models.dev/api.json' } = {}) => {
  try {
    const payload = await fetchJsonCatalogue(url, { sourceId: 'models-dev', fetchImpl, timeoutMs });
    const metadata = {};
    for (const [providerId, provider] of Object.entries(payload ?? {})) {
      for (const [modelId, model] of Object.entries(provider?.models ?? {})) {
        // Reseller prices can differ from first-party rates for the same ID.
        if (!metadata[modelId] || modelProviderId(modelId) === providerId) metadata[modelId] = { ...model, provider: provider?.name ?? providerId };
      }
    }
    return ok([], { metadata, providerCount: Object.keys(payload ?? {}).length });
  } catch (error) {
    return failed(error);
  }
};

export default {
  DEFAULT_CATALOGUE_TIMEOUT_MS,
  extractRouterCatalogueMeta,
  fetchAnthropicCatalogue,
  fetchCodexCliCatalogue,
  fetchJsonCatalogue,
  fetchModelsDevMetadata,
  fetchOpenAiCatalogue,
  fetchRouterCatalogue,
  fetchRouterCatalogueViaExec,
  normalizeCataloguePayload,
};
