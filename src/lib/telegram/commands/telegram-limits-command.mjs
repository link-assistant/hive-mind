import { escapeMarkdown } from '../messages/telegram-markdown.mjs';
import { QUEUE_TOOLS } from '../../queue/work.mjs';
import { lt } from '../../limits/i18n.mjs';
import { t } from '../../i18n/i18n.mjs';
import { formatCodexLimitsSection, formatUsageMessage } from '../../limits/index.mjs';
import { limitsAuthenticationExpired } from '../../limits/usage-limits-cache.mjs';
import { describeLimitsFailure } from '../../limits/unavailable.mjs';
import { hasDisplayableClaudeLimits, hasDisplayableCodexLimits } from '../../limits/visibility.mjs';
import { formatGroupedLimitWindows } from '../../limits/window-format.mjs';

const login = { claude: 'claude auth login', codex: 'codex login', antigravity: 'agy login --no-browser' };
function unavailable(tool, result, locale) {
  if (result?.storage || result?.failureKind === 'storage') {
    const state = ['transient', 'missing', 'incomplete', 'unsafe'].includes(result.cause) ? result.cause : 'unavailable';
    return 'Authentication storage ' + state + '. Quota unknown. Check the configured source and retry.';
  }
  if (result && !limitsAuthenticationExpired(result) && ['temporary', 'rate_limited'].includes(result.failureKind)) return describeLimitsFailure(result, { locale });
  if (result?.failureKind === 'auth' || result?.httpStatus === 401 || (result && limitsAuthenticationExpired(result))) return login[tool] ? `Sign-in required. Run ${login[tool]}.` : 'Sign-in required. Reconnect this provider.';
  return 'Subscription or quota unavailable.';
}

export function parseLimitsOptions(text) {
  const [command, ...args] = String(text).trim().toLowerCase().split(/\s+/);
  if (!/^\/limits(?:@\w+)?$/.test(command)) return null;
  let tool;
  let detailed = false;
  for (const arg of args) {
    if (arg === '--detailed' && !detailed) detailed = true;
    else if (!tool && (arg === 'agy' || QUEUE_TOOLS.includes(arg))) tool = arg === 'agy' ? 'antigravity' : arg;
    else return null;
  }
  return { tool, detailed };
}

function signedOut(result) {
  return result?.failureKind === 'auth' || result?.httpStatus === 401 || limitsAuthenticationExpired(result);
}

function active(result, plan, quota) {
  if (signedOut(result) || /^(inactive|expired|canceled|cancelled|disabled)$/i.test(plan?.status) || /^free$/i.test(plan?.planType || result?.planType)) return false;
  if (plan?.endsAt && Date.parse(plan.endsAt) <= Date.now() && !quota) return false;
  return Boolean(quota || /^(active|trialing)$/i.test(plan?.status) || (plan?.planType && plan.source !== 'stored-token') || ['temporary', 'rate_limited'].includes(result?.failureKind));
}

export async function formatTelegramLimitsMessage(limits, queue, { locale, tool, detailed = false } = {}) {
  const claude = hasDisplayableClaudeLimits(limits.claude) ? limits.claude.usage : null;
  const codex = hasDisplayableCodexLimits(limits.codex) ? limits.codex : null;
  const quota = { claude, codex };
  const plans = {};
  const accessibleTools = new Set();
  for (const name of tool ? [tool] : new Set([...QUEUE_TOOLS, ...Object.keys(queue.queues || {})])) {
    const result = limits[name];
    const plan = limits[name + 'Subscription'];
    if (!Object.hasOwn(quota, name) && result?.success && !signedOut(result)) quota[name] = formatGroupedLimitWindows(result.usage?.groups, { locale });
    if (plan?.success && !signedOut(result) && (quota[name] || plan.subscription?.source !== 'stored-token')) plans[name] = plan.subscription;
    if (tool || detailed || active(result, plans[name], quota[name])) accessibleTools.add(name);
  }
  const queueStatus = await queue.formatStatus({ locale, accessibleTools, strictTools: Boolean(tool || !detailed), onVisibleTool: name => accessibleTools.add(name) });
  function failure(name) {
    if (quota[name]) return null;
    return unavailable(name, limits[name], locale);
  }
  const sections = [];
  for (const name of accessibleTools) {
    if (!/^[a-z0-9-]+$/i.test(name) || name === 'claude') continue;
    if (name === 'codex') sections.push(formatCodexLimitsSection(codex, failure(name), { locale, subscription: plans.codex }));
    else sections.push(`${name === 'antigravity' ? 'Antigravity' : name}\n\n` + '```' + '\n' + (quota[name] || failure(name)) + '\n```');
  }
  const resources = tool ? {} : limits;
  const showClaude = accessibleTools.has('claude');
  const body = formatUsageMessage(showClaude ? claude : null, resources.disk?.diskSpace ?? null, resources.github?.success ? resources.github.githubRateLimit : null, resources.cpu?.cpuLoad ?? null, resources.memory?.memory ?? null, showClaude ? failure('claude') : null, [...sections, queueStatus], {
    locale,
    compact: !detailed,
    toolOnly: Boolean(tool),
    availableWindowsOnly: true,
    subscription: showClaude ? plans.claude : null,
    subscriptionMonthlyUsd: limits.claude?.subscriptionMonthlyUsd,
    telegramRateLimit: resources.telegram?.telegramRateLimit,
  });
  const notices = [];
  if (!tool) {
    const { describe, readState } = await import('../../../pressure/state.mjs');
    const [state, operator] = await Promise.all(['current', 'operator'].map(name => readState(name).catch(() => null)));
    const summary = describe(state, detailed, Date.now(), operator?.hold);
    if (summary) notices.push(escapeMarkdown(summary));
  }
  for (const name of accessibleTools) {
    if (limits[name]?.stale || limits[name + 'Subscription']?.stale) notices.push(escapeMarkdown(name) + ' · ' + lt('stale', {}, { locale }));
    if (tool) {
      const auth = signedOut(limits[name]) ? 'signedout' : quota[name] || plans[name]?.source === 'authenticated-profile' ? 'authenticated' : 'unknown';
      notices.push(lt(auth, {}, { locale }) + ' · ' + lt('plan', {}, { locale }) + ' ' + escapeMarkdown(plans[name]?.planType || limits[name]?.planType || lt('unknown', {}, { locale })));
    }
  }
  return [t('telegram.usage_limits_title', {}, { locale }), body, ...notices].join('\n\n');
}
