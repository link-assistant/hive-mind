import { currentHost } from '../git-hosting/context.mjs';
import { adapterCommand } from '../git-hosting/routing.mjs';
/** Prompt builders remain synchronous; i18n preloads the locale tree once. */
import { getWorkLocale, getSupportedLocales, loadTranslations } from '../i18n/i18n.mjs';

const catalogues = new Map();
for (const locale of getSupportedLocales()) catalogues.set(locale, await loadTranslations(locale));
const english = catalogues.get('en');
const constantKeys = new Map(
  Object.entries(english)
    .filter(([key]) => key.startsWith('prompt.'))
    .map(([key, value]) => [value, key])
);

/** Only double braces interpolate; shell/JSON single braces and inserted payloads stay literal. */
export function promptText(key, params = {}, { locale = getWorkLocale() } = {}) {
  const template = catalogues.get(locale)?.[key] ?? english[key];
  if (typeof template !== 'string') throw new Error(`Missing prompt template: ${key}`);
  // Adapt instructions before interpolation. Never rewrite a user's issue body.
  const host = currentHost();
  const text =
    host.name === 'github'
      ? template
      : template
          .split('\n')
          .map(line => {
            // A linked GitHub attachment or gist still needs GitHub credentials.
            // Never substitute the active repository's credentials in that command.
            if (line.includes('gh auth token') || line.includes('gh gist view')) return line;
            // github-retry-ok: translates prompt examples, no shell execution here.
            return line
              .replaceAll('https://github.com/{{owner}}/{{repo}}/issues/', 'https://' + host.hostname + '/{{owner}}/{{repo}}/' + host.issue + '/')
              .replaceAll('https://github.com/{{screenshotRepoPath}}/blob/', 'https://' + host.hostname + '/{{screenshotRepoPath}}/' + (host.name === 'gitlab' ? '-/raw/' : 'raw/'))
              .replaceAll('/issues/{{prNumber}}/comments', '/pulls/{{prNumber}}/conversation')
              .replaceAll('gh search code --owner {{owner}}', 'git grep -n -e')
              .replace(/\bgh (?=(?:api|pr|issue|repo|run) )/g, () => adapterCommand() + ' ')
              .replaceAll('GitHub', host.displayName);
          })
          .join('\n');
  return text.replace(/\{\{\s*([\w.$:-]+)\s*\}\}/g, (match, name) => (Object.hasOwn(params, name) ? String(params[name]) : match));
}

/** Preserve exported English string constants while resolving their runtime work locale. */
export function localizePromptConstant(value) {
  const key = constantKeys.get(value);
  return key ? promptText(key) : value;
}

/** The PR head can differ from both the base and the fork used for cloning. */
export function screenshotParameters({ owner, repo, branchName, argv, forkedRepo }) {
  const base = owner + '/' + repo;
  const screenshotRepoPath = argv?.pullRequestHeadRepository || argv?.workRepository || (typeof forkedRepo === 'string' && forkedRepo) || base;
  const screenshotMode = screenshotRepoPath.toLowerCase() === base.toLowerCase() ? promptText('prompt.system.visual.same') : promptText('prompt.system.visual.fork');
  return { screenshotRepoPath, branchName, screenshotMode };
}
