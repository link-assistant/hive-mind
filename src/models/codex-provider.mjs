import { fetchJsonWithRetry } from '../lib/network/retry.mjs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { normalizeCataloguePayload } from '../lib/models/catalogue-fetch.mjs';
import { isRouterEnabled } from '../lib/router/isolation.mjs';
import { traceModelResolution } from './aliases.mjs';

const CACHE_TTL_MS = 60_000;
const FAILED_CACHE_TTL_MS = 5_000;
const MODEL_ID = /^[a-z0-9][a-z0-9._:/@+-]*$/i;
let cachedCatalogue;

const modelId = value => (typeof value === 'string' && MODEL_ID.test(value) ? value : null);

async function fetchProviderModels(baseUrl, token, fetchImpl, timeoutMs) {
  try {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`;
    url.hash = '';
    const key = url.href;
    if (cachedCatalogue?.key !== key || cachedCatalogue.token !== token || cachedCatalogue.fetchImpl !== fetchImpl || Date.now() >= cachedCatalogue.expires) {
      const entry = { key, token, fetchImpl, expires: Infinity };
      cachedCatalogue = entry;
      entry.result = requestCatalogue(url, token, fetchImpl, timeoutMs).then(models => {
        entry.expires = Date.now() + (models === null ? FAILED_CACHE_TTL_MS : CACHE_TTL_MS);
        return models;
      });
    }
    return await cachedCatalogue.result;
  } catch {
    return null;
  }
}

async function requestCatalogue(url, token, fetchImpl, timeoutMs) {
  try {
    const { response, data: payload } = await fetchJsonWithRetry(
      url,
      {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      },
      { fetchImpl }
    );
    if (!response.ok) {
      await response.body?.cancel();
      traceModelResolution('configured Codex provider catalogue returned an error', { status: response.status });
      return null;
    }
    if (payload?.error || payload?.success === false || (payload?.errors && (!Array.isArray(payload.errors) || payload.errors.length))) {
      traceModelResolution('configured Codex provider reported a catalogue error');
      return null;
    }
    const native = Array.isArray(payload?.models);
    const entries = native ? payload.models : payload?.data;
    if (!Array.isArray(entries) || !entries.every(entry => modelId(native ? entry?.slug : entry?.id))) return null;
    return normalizeCataloguePayload({ shape: native ? 'codex-provider' : 'openai', payload });
  } catch {
    traceModelResolution('configured Codex provider catalogue request failed');
    return null;
  }
}

/** Read the operator's active provider. An unavailable catalogue is distinct from an empty one. */
export async function getConfiguredCodexProvider({ useRouter = false, env = process.env, homeDir = env.HOME || homedir(), fetchImpl = globalThis.fetch, timeoutMs = 5_000 } = {}) {
  if (isRouterEnabled({ useRouter, env })) return null;
  let config;
  try {
    config = parse(await readFile(join(env.CODEX_HOME || join(homeDir, '.codex'), 'config.toml'), 'utf8'), { integersAsBigInt: 'asNeeded' });
  } catch (error) {
    if (error.code !== 'ENOENT') traceModelResolution('configured Codex provider could not be read');
    return null;
  }

  const providerName = config.model_provider;
  if (typeof providerName !== 'string' || !Object.hasOwn(config.model_providers ?? {}, providerName)) return null;
  const provider = config.model_providers[providerName];
  if (typeof provider?.base_url !== 'string' || !provider.base_url.trim()) return null;

  const token = typeof provider.env_key === 'string' && Object.hasOwn(env, provider.env_key) ? env[provider.env_key] : undefined;
  return { model: modelId(config.model), models: await fetchProviderModels(provider.base_url, token, fetchImpl, timeoutMs) };
}
