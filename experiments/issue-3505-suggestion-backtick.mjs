// Issue #3505: a "Did you mean" suggestion is placed in a code span; a backtick
// typed by the user would close the span early and break the whole reply.
import { initI18n, t } from '../src/lib/i18n/i18n.mjs';
import { validateTelegramGitHubUrl } from '../src/lib/telegram/url-validation.mjs';
import { validateTelegramText } from '../src/lib/telegram/messages/telegram-markdown-validator.mjs';

await initI18n?.();
const raw = process.argv[2] || 'https://github.com\\owner\\repo\\issues\\1?q=a`b';
const validation = validateTelegramGitHubUrl(raw, { allowedTypes: ['issue', 'pull', 'repo'] });
let message = `❌ ${validation.error}`;
if (validation.suggestion) message += `\n\n${t('telegram.did_you_mean', { suggestion: validation.suggestion }, { locale: 'en' })}`;
console.log(message);
console.log(JSON.stringify(validateTelegramText(message, 'Markdown')));
