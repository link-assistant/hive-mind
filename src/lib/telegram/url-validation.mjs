import { buildUrl } from '../git-hosting/hosts.mjs';
import { parseUrl as parseGitHubUrl } from '../git-hosting/urls.mjs';

import { formatUrlRepairs, hasNotableRepair, namesGitHubHost } from '../github/urls/url-recovery.mjs';
import { formatInputLocationMarkdown } from '../runtime/errors/input-diagnostics.mjs';
import { t } from '../i18n/i18n.mjs';
import { cleanNonPrintableChars, escapeMarkdown, makeSpecialCharsVisible } from './messages/telegram-markdown.mjs';

/** Validate the selected URL, retaining precise input diagnostics on rejection. */
export function validateTelegramGitHubUrl(rawUrl, { allowedTypes = ['issue', 'pull'], commandName = 'solve', locale = null } = {}) {
  if (!rawUrl) return { valid: false, error: t('telegram.missing_github_url', { commandName }, { locale }) };
  const url = cleanNonPrintableChars(rawUrl);
  const parsed = parseGitHubUrl(url);
  const reject = error => ({
    valid: false,
    error: `${error}\n\n${formatInputLocationMarkdown(url, parsed.inputLocation || { label: 'URL' })}`,
    // Shown in a code span (`telegram.did_you_mean`), where a backtick cannot be
    // escaped and would end the span early (#3505); `%60` is the same URL.
    suggestion: parsed.suggestion ? String(parsed.suggestion).replace(/`/g, '%60') : parsed.suggestion,
  });
  if (!parsed.provider && !namesGitHubHost(url)) return reject(t('telegram.first_arg_must_be_github_url', {}, { locale }));
  if (!parsed.valid) return reject(escapeMarkdown(parsed.error || 'Invalid GitHub URL'));
  const recoveryNotice = hasNotableRepair(parsed.repairs) ? t('telegram.url_recovered', { original: escapeMarkdown(makeSpecialCharsVisible(rawUrl)), used: escapeMarkdown(parsed.canonical), repairs: escapeMarkdown(formatUrlRepairs(parsed.repairs, { notableOnly: true })) }, { locale }) : null;
  if (!allowedTypes.includes(parsed.type)) {
    const allowedTypesStr = allowedTypes.map(type => (type === 'pull' ? 'pull request' : type)).join(', ');
    const baseUrl = buildUrl({ ...parsed, type: 'repo' });
    const escapedUrl = escapeMarkdown(url);
    const escapedBaseUrl = escapeMarkdown(baseUrl);
    let error;
    if (parsed.type === 'issues_list') error = t('telegram.url_issues_list_error', { url: escapedBaseUrl, example: escapeMarkdown(buildUrl({ ...parsed, type: 'issue', number: 1 })) }, { locale });
    else if (parsed.type === 'pulls_list') error = t('telegram.url_pulls_list_error', { url: escapedBaseUrl, example: escapeMarkdown(buildUrl({ ...parsed, type: 'pull', number: 1 })) }, { locale });
    else if (parsed.type === 'repo') error = t('telegram.url_repo_error', { allowedTypes: allowedTypesStr, url: escapedUrl, example: escapeMarkdown(buildUrl({ ...parsed, type: 'issue', number: 1 })) }, { locale });
    else error = t('telegram.url_must_be_type', { allowedTypes: allowedTypesStr, type: parsed.type.replace('_', ' ') }, { locale });
    return reject(error);
  }
  return { valid: true, parsed, normalizedUrl: url, recoveryNotice };
}
