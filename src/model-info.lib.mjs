import https from 'node:https';

const buildLookupIds = modelId => (modelId?.includes('/') ? [modelId.split('/').pop(), modelId] : [modelId]);

const buildProviderPriority = (modelId, preferredProviderIds = []) => {
  const inferredProviderIds = [];
  if (modelId?.startsWith('claude-')) inferredProviderIds.push('anthropic');
  if (modelId?.startsWith('gpt-') || modelId?.startsWith('chatgpt-')) inferredProviderIds.push('openai');
  return [...new Set([...preferredProviderIds, ...inferredProviderIds])];
};

const findProviderModel = (apiData, providerIds, lookupIds) => {
  for (const providerId of providerIds) {
    const provider = apiData[providerId];
    if (!provider?.models) continue;
    for (const lookupId of lookupIds) {
      if (provider.models[lookupId]) {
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
export const fetchModelsDevApi = ({ get = https.get, timeoutMs = MODELS_DEV_TIMEOUT_MS, url = MODELS_DEV_API_URL } = {}) =>
  new Promise((resolve, reject) => {
    let request;
    const timer = setTimeout(() => {
      const error = new Error(`models.dev did not answer within ${timeoutMs} ms`);
      request?.destroy(error);
      reject(error);
    }, timeoutMs);
    const settle = (fn, value) => {
      clearTimeout(timer);
      fn(value);
    };
    try {
      request = get(url, onResponse);
    } catch (error) {
      settle(reject, error);
      return;
    }
    request.on('error', error => settle(reject, error));
    function onResponse(res) {
      if (res.statusCode && res.statusCode >= 400) {
        res.resume();
        settle(reject, new Error(`models.dev answered HTTP ${res.statusCode}`));
        return;
      }
      let data = '';
      res.on('data', chunk => {
        data += chunk;
      });
      res.on('error', error => settle(reject, error));
      res.on('end', () => {
        try {
          settle(resolve, JSON.parse(data));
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
    const lookupIds = buildLookupIds(modelId);
    const preferredProviderIds = Array.isArray(options.preferredProviderIds) ? options.preferredProviderIds : [];
    const providerPriority = buildProviderPriority(modelId, preferredProviderIds);
    return findProviderModel(apiData, providerPriority, lookupIds) || findProviderModel(apiData, Object.keys(apiData), lookupIds);
  } catch {
    // If we can't fetch model info, return null and continue without it.
    return null;
  }
};
