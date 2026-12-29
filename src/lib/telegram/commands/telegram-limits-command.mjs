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

export async function formatTelegramLimitsMessage(limits, queue, { locale } = {}) {
  const claude = hasDisplayableClaudeLimits(limits.claude) ? limits.claude.usage : null;
  const codex = hasDisplayableCodexLimits(limits.codex) ? limits.codex : null;
  const claudeError = claude ? null : unavailable('claude', limits.claude, locale);
  const codexError = codex ? null : unavailable('codex', limits.codex, locale);
  const antigravity = (limits.antigravity?.success && !limitsAuthenticationExpired(limits.antigravity) && formatGroupedLimitWindows(limits.antigravity.usage?.groups, { locale })) || unavailable('antigravity', limits.antigravity, locale);
  const accessibleTools = new Set([...Object.keys(login), ...Object.keys(queue.queues || {})]);
  const queueStatus = await queue.formatStatus({ locale, accessibleTools, onVisibleTool: tool => accessibleTools.add(tool) });

  const codexSection = codex || codexError ? formatCodexLimitsSection(codex, codexError, { locale, subscription: codex && limits.codexSubscription?.success ? limits.codexSubscription.subscription : null }) : '';
  // The provider title and fences are static. Only the sanitized quota body goes inside the fence.
  const antigravitySection = antigravity ? `Antigravity\n\n\`\`\`\n${antigravity}\n\`\`\`` : '';
  const otherSections = [...accessibleTools].filter(tool => !login[tool] && /^[a-z0-9-]+$/i.test(tool)).map(tool => `${tool}\n\n\`\`\`\n${(limits[tool]?.success && formatGroupedLimitWindows(limits[tool].usage?.groups, { locale })) || unavailable(tool, limits[tool], locale)}\n\`\`\``);
  const body = formatUsageMessage(claude, limits.disk?.diskSpace ?? null, limits.github?.success ? limits.github.githubRateLimit : null, limits.cpu?.cpuLoad ?? null, limits.memory?.memory ?? null, claudeError, [codexSection, antigravitySection, ...otherSections, queueStatus], {
    locale,
    availableWindowsOnly: true,
    subscription: claude && limits.claudeSubscription?.success ? limits.claudeSubscription.subscription : null,
    subscriptionMonthlyUsd: limits.claude?.subscriptionMonthlyUsd,
    telegramRateLimit: limits.telegram?.telegramRateLimit,
  });
  return `${t('telegram.usage_limits_title', {}, { locale })}\n\n${body}`;
}
