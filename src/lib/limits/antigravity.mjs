import { commandOutput, isTransientNetworkError } from '../runtime/errors/transient-errors.mjs';
import { retryNetwork } from '../network/retry.mjs';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify, stripVTControlCharacters } from 'node:util';
import { sanitizeCredentialText } from '../logging/sanitize/credential-sanitization-core.mjs';
import { isTemporaryLimitsHttpStatus, temporaryLimitsFailure } from './unavailable.mjs';
import { DEFAULT_QUEUE_THRESHOLD, DEFAULT_WEEKLY_THRESHOLD, thresholdToPercent } from '../queue/config.mjs';
import { extractResetTime } from './usage-limit.mjs';
import { isRouterEnabled } from '../router/isolation.mjs';

const execFileAsync = promisify(execFile);
const periods = {
  'five hour': { labelKey: 'five_hour_limit_session', windowSeconds: 5 * 3600, threshold: thresholdToPercent(DEFAULT_QUEUE_THRESHOLD) },
  weekly: { labelKey: 'current_week', windowSeconds: 7 * 86400, threshold: thresholdToPercent(DEFAULT_WEEKLY_THRESHOLD) },
};

export function parseAntigravityQuotaGroups(report) {
  const groups = new Map();
  const observedAt = Date.now();
  for (const line of stripVTControlCharacters(String(report ?? '')).split(/\r?\n/)) {
    const fields = line.split('\t');
    if (fields.length !== 4) continue;
    const [model, label, remaining, rawReset] = fields.map(field => field.trim());
    const period = label.match(/^(Five Hour|Weekly) Limit Remaining$/i)?.[1];
    const percent = remaining.match(/^(\d{1,3}(?:\.\d+)?)%$/)?.[1];
    if (!model || !period || percent === undefined) continue;
    const resetsAt = /^\d{4}-\d{2}-\d{2}T\S+(?:Z|[+-]\d{2}:\d{2})$/i.test(rawReset) ? rawReset : extractResetTime(rawReset, observedAt);
    if (!resetsAt || !Number.isFinite(Date.parse(resetsAt))) continue;
    const percentage = 100 - Number(percent);
    if (percentage < 0) continue;
    const name = sanitizeCredentialText(model).replaceAll('`', "'");
    const window = { ...periods[period.toLowerCase()], percentage, resetsAt };
    if (!groups.has(name)) groups.set(name, new Map());
    groups.get(name).set(window.windowSeconds, window);
  }
  return Array.from(groups, ([name, windows]) => ({ name, windows: [...windows.values()].sort((a, b) => a.windowSeconds - b.windowSeconds) }));
}

// Keep every group for /limits. Admission and recovery need the most
// restrictive active window, including its own reset and model group.
function activeQuotaWindows(groups, now = Date.now()) {
  const selected = {};
  for (const { name, windows } of groups) {
    for (const { windowSeconds, percentage, resetsAt } of windows) {
      const reset = Date.parse(resetsAt);
      if (reset <= now) continue;
      const key = windowSeconds === periods.weekly.windowSeconds ? 'allModels' : 'currentSession';
      const current = selected[key];
      if (!current || percentage > current.percentage || (percentage === current.percentage && reset > Date.parse(current.resetsAt))) {
        selected[key] = { percentage, resetsAt: new Date(reset).toISOString(), modelGroup: name };
      }
    }
  }
  return selected;
}

const activeChecks = new WeakMap();

export async function getAntigravityLimits({ env, cache, ttlMs, verbose, run = execFileAsync }) {
  if (isRouterEnabled({ env })) return { success: false, error: 'Check the upstream provider quota in Router.' };
  if (env.GEMINI_API_KEY) return { success: false, error: 'Check Gemini API key usage in Google AI Studio.' };
  const command = env.ANTIGRAVITY_PATH || 'agy';
  const key = `antigravity-auth:${env.HOME || homedir()}:${env.DBUS_SESSION_BUS_ADDRESS || ''}:${command}`;
  if (!activeChecks.has(cache)) activeChecks.set(cache, new Map());
  const pending = activeChecks.get(cache);
  if (pending.has(key)) return pending.get(key);
  const check = (async () => {
    let output;
    let timedOut = false;
    try {
      output = await retryNetwork(remaining => run(command, ['usage', '--output-format', 'text'], { env, timeout: remaining, maxBuffer: 64 * 1024 }), { timeoutMs: 10_000 });
      const groups = parseAntigravityQuotaGroups(output.stdout);
      if (groups.length) {
        cache.set(key, true, ttlMs);
        const report = sanitizeCredentialText(stripVTControlCharacters(String(output.stdout)))
          .trim()
          .replaceAll('`', "'")
          .slice(0, 900);
        return { success: true, usage: { groups, report, ...activeQuotaWindows(groups) } };
      }
    } catch (error) {
      if (error?.code === 'ENOENT') {
        cache.delete(key);
        return { success: false, unavailable: true, error: 'Install the Antigravity CLI to view account quota.' };
      }
      output = error;
      timedOut = error?.killed && error.signal === 'SIGTERM';
    }
    const detail = stripVTControlCharacters(commandOutput(output)).trim();
    const statusMatch = detail.match(/\b(?:HTTP(?: status)?|status(?: code)?)\s*[:=]?\s*(\d{3})\b/i);
    const status = Number(statusMatch?.[1]);
    const temporary = timedOut || status === 429 || isTemporaryLimitsHttpStatus(status) || (!status && isTransientNetworkError(output));
    // The CLI has no separate auth status command. A recent successful quota
    // lookup is evidence of sign-in, and every new command checks for logout.
    const authFailure = /\b(?:signed[ -]?in|sign[ -]?in|log[ -]?in|unauthenticated|unauthorized|invalid_grant)\b/i.test(detail) || status === 401 || status === 403;
    if (verbose) console.log(`[VERBOSE] /limits Antigravity quota unavailable (${status || (timedOut ? 'timeout' : authFailure ? 'sign-in required' : 'no usable windows')})`);
    if (!authFailure && temporary) return { ...temporaryLimitsFailure('antigravity', { status: status || null, cause: timedOut ? 'timeout' : null }), authenticated: Boolean(cache.get(key)) };
    if (authFailure || !temporary) cache.delete(key);
    return { success: false, failureKind: authFailure ? 'auth' : 'unavailable', error: sanitizeCredentialText(detail).replaceAll('`', "'").slice(0, 900) || 'No Antigravity account quota was returned.' };
  })();
  pending.set(key, check);
  try {
    return await check;
  } finally {
    pending.delete(key);
  }
}
