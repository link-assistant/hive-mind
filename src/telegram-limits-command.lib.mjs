import { t } from './i18n.lib.mjs';
import { formatCodexLimitsSection, formatUsageMessage, hasDisplayableCodexLimits } from './limits.lib.mjs';
import { describeAuthenticatedLimitsFailure } from './limits-unavailable.lib.mjs';
import { formatGroupedLimitWindows, hasLimitPercentage } from './limits-window-format.lib.mjs';

export async function formatTelegramLimitsMessage(limits, queue, { locale } = {}) {
  const claudeError = describeAuthenticatedLimitsFailure(limits.claude, { locale });
  const codexError = describeAuthenticatedLimitsFailure(limits.codex, { locale });
  const claude = limits.claude?.success && [limits.claude.usage?.currentSession, limits.claude.usage?.allModels, limits.claude.usage?.sonnetOnly].some(hasLimitPercentage) ? limits.claude.usage : null;
  const codex = hasDisplayableCodexLimits(limits.codex) ? limits.codex : null;
  const antigravity = limits.antigravity?.success ? formatGroupedLimitWindows(limits.antigravity.usage?.groups, { locale }) : describeAuthenticatedLimitsFailure(limits.antigravity, { locale });

  const accessibleTools = new Set();
  if (claude || claudeError) accessibleTools.add('claude');
  if (codex || codexError) accessibleTools.add('codex');
  if (antigravity) accessibleTools.add('antigravity');
  const queueStatus = await queue.formatStatus({ locale, accessibleTools });

  const codexSection = codex || codexError ? formatCodexLimitsSection(codex, codexError, { locale, subscription: codex && limits.codexSubscription?.success ? limits.codexSubscription.subscription : null }) : '';
  // The provider title and fences are static. Only the sanitized quota body goes inside the fence.
  const antigravitySection = antigravity ? `Antigravity\n\n\`\`\`\n${antigravity}\n\`\`\`` : '';
  const body = formatUsageMessage(claude, limits.disk?.success ? limits.disk.diskSpace : null, limits.github?.success ? limits.github.githubRateLimit : null, limits.cpu?.success ? limits.cpu.cpuLoad : null, limits.memory?.success ? limits.memory.memory : null, claudeError, [codexSection, antigravitySection, queueStatus], {
    locale,
    availableWindowsOnly: true,
    subscription: claude && limits.claudeSubscription?.success ? limits.claudeSubscription.subscription : null,
    subscriptionMonthlyUsd: limits.claude?.subscriptionMonthlyUsd,
    telegramRateLimit: limits.telegram?.telegramRateLimit,
  });
  return `${t('telegram.usage_limits_title', {}, { locale })}\n\n${body}`;
}
