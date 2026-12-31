/** Read the explicitly selected Router authority; never fall back to vendor auth. */
import { fetchJsonWithRetry } from '../network/retry.mjs';
import { createHash } from 'node:crypto';
import { isRouterEnabled, resolveRouterBaseUrl } from '../router/isolation.mjs';
import { formatLocalizedResetTime } from './i18n.mjs';
import { getClaudeMonthlyPlanUsd, getCodexMonthlyPlanUsd } from './plan-size.mjs';
import { isTemporaryLimitsHttpStatus, limitsFetchErrorCause, temporaryLimitsFailure } from './unavailable.mjs';
import { hasDisplayableClaudeLimits, hasDisplayableCodexLimits } from './visibility.mjs';
import { cacheTtl } from '../config/config.mjs';

const cached = new Map();
const pending = new Map();
const TTL_MS = 10000;

function windowInfo(window) {
  const resetsAt = window?.resets_at || null;
  return { percentage: window?.used_percentage ?? null, resetsAt, resetTime: formatLocalizedResetTime(resetsAt), windowSeconds: window?.window_seconds ?? null };
}

function mapUsage(tool, record) {
  const windows = record.windows;
  const session = tool === 'claude' ? windows.find(w => w.name === 'five_hour') : windows.find(w => w.window_seconds > 0 && w.window_seconds < 86400) || windows.find(w => w.name === 'primary' && !w.window_seconds);
  const weekly = tool === 'claude' ? windows.find(w => w.name === 'seven_day') : windows.find(w => w.window_seconds >= 86400) || windows.find(w => w.name === 'secondary' && !w.window_seconds);
  return { currentSession: windowInfo(session), allModels: windowInfo(weekly), sonnetOnly: windowInfo(windows.find(w => w.name === 'seven_day_sonnet')) };
}

export async function getSelectedRouterLimits(tool, { env = process.env, verbose = false, fresh = false, signal = null } = {}) {
  if (!isRouterEnabled({ env })) return null;
  const provider = tool === 'claude' ? 'anthropic' : 'openai';
  const unavailable = message => ({ success: false, source: 'router', error: `Router ${provider} limits: ${message}` });
  const endpoint = resolveRouterBaseUrl({ env });
  if (endpoint.error || !endpoint.baseUrl) return unavailable('invalid endpoint configuration.');
  const token = env.HIVE_MIND_ROUTER_TOKEN;
  if (!token) return unavailable('no HIVE_MIND_ROUTER_TOKEN is configured for the selected authority.');
  // Partition by authority without retaining or printing the client token in keys.
  const key = createHash('sha256')
    .update(JSON.stringify([endpoint.baseUrl, token, provider]))
    .digest('hex');
  const hit = cached.get(key);
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.result;
  // A recovery probe must observe the authority after the resume request.
  // A display read may have started before logout or quota exhaustion.
  if (!fresh && pending.has(key)) return pending.get(key);
  const temporarilyUnavailable = details => {
    // A configured Router client token alone does not verify the upstream account.
    const hasLimits = tool === 'claude' ? hasDisplayableClaudeLimits : hasDisplayableCodexLimits;
    const authenticated = Boolean(hit && Date.now() - hit.at < cacheTtl.api && hasLimits(hit.result));
    return { ...temporaryLimitsFailure(tool, details), source: 'router', authenticated };
  };
  const request = (async () => {
    try {
      const { response, data } = await fetchJsonWithRetry(`${endpoint.baseUrl}/api/usage/${provider}`, { headers: { Accept: 'application/json', Authorization: `Bearer ${token}` }, signal: signal || AbortSignal.timeout(30000) }, { retryRateLimit: false });
      if (verbose) console.log(`[VERBOSE] /limits authority=router provider=${provider} HTTP ${response.status}`);
      if (!response.ok) {
        await response.body?.cancel();
        // Issue #4053: an overloaded/unreachable authority is temporary; the next /limits call asks again.
        if (response.status === 429 || isTemporaryLimitsHttpStatus(response.status)) return temporarilyUnavailable({ status: response.status });
        return unavailable(`usage API returned HTTP ${response.status}; check the backend version and client authorization.`);
      }
      if (data.schema_version !== 1 || !Array.isArray(data.subscriptions)) return unavailable('unsupported usage response schema.');
      const record = data.subscriptions.find(item => item?.provider === provider);
      if (!record || record.state !== 'available') return unavailable('the selected backend could not verify current usage.');
      if (!Array.isArray(record.windows)) return unavailable('invalid usage window data.');
      const usage = { ...mapUsage(tool, record), allowed: record.allowed ?? null, limitReached: record.limit_reached ?? null };
      return {
        success: true,
        source: 'router',
        usage,
        planType: record.plan || null,
        subscriptionMonthlyUsd: tool === 'claude' ? getClaudeMonthlyPlanUsd({ planType: record.plan, rateLimitTier: record.rate_limit_tier, hasSessionWindow: record.windows.some(window => window.name === 'five_hour'), weeklyPercentage: usage.allModels.percentage }) : getCodexMonthlyPlanUsd(record.plan),
        subscription: { source: 'router', planType: record.plan || null, status: record.status || null, endsAt: record.subscription_end || null, trialEndsAt: record.trial_end || null },
        credits: record.credits || null,
        additionalRateLimits: (record.additional_limits || []).map(limit => ({
          limitId: limit.metered_feature || null,
          limitName: limit.limit_name || limit.name || 'additional',
          ...mapUsage(tool, limit),
          allowed: limit.allowed ?? null,
          limitReached: limit.limit_reached ?? null,
        })),
      };
    } catch (error) {
      // Errors/bodies from an authority can contain credentials or identifiers.
      if (error?.name !== 'SyntaxError') return temporarilyUnavailable({ cause: limitsFetchErrorCause(error) });
      return unavailable('usage request failed; check connectivity and the backend contract.');
    }
  })();
  pending.set(key, request);
  try {
    const result = await request;
    // Issue #4053: a temporary failure is not remembered, so the next /limits call asks again.
    if (pending.get(key) === request && result?.failureKind !== 'temporary') {
      if (cached.size >= 32) cached.delete(cached.keys().next().value);
      cached.set(key, { at: Date.now(), result });
    }
    return result;
  } finally {
    if (pending.get(key) === request) pending.delete(key);
  }
}
