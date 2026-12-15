import { t } from './i18n.lib.mjs';
import { formatCodexLimitsSection, formatUsageMessage } from './limits.lib.mjs';
import { limitsAuthenticationExpired } from './usage-limits-cache.lib.mjs';
import { describeLimitsFailure } from './limits-unavailable.lib.mjs';
import { hasDisplayableClaudeLimits, hasDisplayableCodexLimits } from './limits-visibility.lib.mjs';
import { formatGroupedLimitWindows } from './limits-window-format.lib.mjs';

const login = { claude: 'claude auth login', codex: 'codex login', antigravity: 'agy login --no-browser' };
function unavailable(tool, result, locale) {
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
  const body = formatUsageMessage(claude, limits.disk?.success ? limits.disk.diskSpace : null, limits.github?.success ? limits.github.githubRateLimit : null, limits.cpu?.success ? limits.cpu.cpuLoad : null, limits.memory?.success ? limits.memory.memory : null, claudeError, [codexSection, antigravitySection, ...otherSections, queueStatus], {
    locale,
    availableWindowsOnly: true,
    subscription: claude && limits.claudeSubscription?.success ? limits.claudeSubscription.subscription : null,
    subscriptionMonthlyUsd: limits.claude?.subscriptionMonthlyUsd,
    telegramRateLimit: limits.telegram?.telegramRateLimit,
  });
  return `${t('telegram.usage_limits_title', {}, { locale })}\n\n${body}`;
}
