import { retryNetwork } from '../network/retry.mjs';
import https from 'node:https';
import { createGunzip } from 'node:zlib';

export const bareModelId = modelId =>
  modelId
    .split('/')
    .pop()
    .replace(/^openai\./u, '');

export const modelProviderId = id => {
  if (id.startsWith('claude-')) return 'anthropic';
  if (/^(?:chat)?gpt-/u.test(id)) return 'openai';
  if (id.startsWith('gemini-')) return 'google';
  return null;
};

export const lookupModelInfo = (apiData, modelId, preferredProviderIds = []) => {
  const bare = bareModelId(modelId);
  const route = modelId.includes('/') ? modelId.split('/')[0] : null;
  const priority = [...preferredProviderIds, route, modelProviderId(bare)].filter(Boolean);
  const ids = [...new Set([modelId, bare])];
  return findProviderModel(apiData, priority, ids) ?? findProviderModel(apiData, Object.keys(apiData), ids);
};

const findProviderModel = (apiData, providerIds, lookupIds) => {
  for (const providerId of providerIds) {
    const provider = apiData[providerId];
    if (!provider?.models) continue;
    for (const lookupId of lookupIds) {
      if (Object.hasOwn(provider.models, lookupId)) {
        return {
          ...provider.models[lookupId],
          provider: provider.name || providerId,
        };
      }
    }
  }
  return null;
};

export const MODELS_DEV_API_URL = 'https://models.dev/api.json';

const parsedModelsDevTimeout = Number.parseInt(process.env.HIVE_MIND_MODELS_DEV_TIMEOUT_MS ?? '', 10);
// models.dev only enriches output (vision support, pricing, limits). A slow or stalled response
// must not hold up solve, so the whole request gets one deadline. Unset, 0 or invalid keeps 10 s.
export const MODELS_DEV_TIMEOUT_MS = parsedModelsDevTimeout > 0 ? parsedModelsDevTimeout : 10_000;

/**
 * Downloads and parses the models.dev catalogue within one overall deadline.
 * Without it a stalled connection kept solve alive with nothing left to do
 * (seen in CI as a 30 s SIGTERM of `solve --only-prepare-command`).
 * @param {Object} [options]
 * @param {Function} [options.get] https.get-compatible function (injected in tests)
 * @param {number} [options.timeoutMs] Deadline for the whole request, body included
 * @returns {Promise<Object>} Parsed catalogue; rejects on network, HTTP, parse or deadline failure
 */
export const fetchModelsDevApi = ({ get = https.get, timeoutMs = MODELS_DEV_TIMEOUT_MS, url = MODELS_DEV_API_URL } = {}) => retryNetwork(remaining => fetchOnce(get, url, remaining, timeoutMs), { timeoutMs });

const fetchOnce = (get, url, remainingMs, timeoutMs) =>
  new Promise((resolve, reject) => {
    let request;
    const timer = setTimeout(() => {
      const error = new Error(`models.dev did not answer within ${timeoutMs} ms`);
      request?.destroy(error);
      reject(error);
    }, remainingMs);
    const settle = (fn, value) => {
      clearTimeout(timer);
      fn(value);
    };
    try {
      request = get(url, { headers: { 'Accept-Encoding': 'gzip' } }, onResponse);
    } catch (error) {
      settle(reject, error);
      return;
    }
    request.on('error', error => settle(reject, error));
    function onResponse(res) {
      if (res.statusCode !== 200) {
        res.destroy();
        settle(reject, new Error(`models.dev answered HTTP ${res.statusCode}`));
        return;
      }
      // The multi-megabyte catalogue can exceed the request deadline uncompressed.
      const body = res.headers?.['content-encoding'] === 'gzip' ? res.pipe(createGunzip()) : res;
      if (body !== res) res.on('error', error => body.destroy(error));
      let data = '';
      body.setEncoding('utf8');
      body.on('data', chunk => {
        data += chunk;
      });
      body.on('error', error => {
        res.destroy();
        settle(reject, error);
      });
      body.on('end', () => {
        try {
          if (res.complete === false) throw new Error('Incomplete models.dev catalogue');
          const response = JSON.parse(data);
          if (!response || typeof response !== 'object' || Array.isArray(response) || response.error) throw new Error('Invalid models.dev catalogue');
          settle(resolve, response);
        } catch (error) {
          settle(reject, error);
        }
      });
    }
  });

/**
 * Fetches model information from models.dev.
 * @param {string} modelId - The model ID (e.g., "claude-sonnet-4-5-20250929")
 * @param {Object} [options]
 * @param {string[]} [options.preferredProviderIds] Provider IDs to check before the default search order.
 * @returns {Promise<Object|null>} Model information or null if not found
 */
export const fetchModelInfo = async (modelId, options = {}) => {
  if (!modelId) return null;
  try {
    const apiData = await fetchModelsDevApi();
    return lookupModelInfo(apiData, modelId, Array.isArray(options.preferredProviderIds) ? options.preferredProviderIds : []);
  } catch {
    // If we can't fetch model info, return null and continue without it.
    return null;
  }
};
