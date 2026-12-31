import { currentHost } from '../../git-hosting/context.mjs';
import { quietProbe } from '../../runtime/quiet-probe.mjs';
/**
 * Identity helpers for tokens that cannot read `GET /user`.
 *
 * GitHub App installation tokens, including the Actions `GITHUB_TOKEN`, are
 * rejected by `gh api user` with HTTP 403 "Resource not accessible by
 * integration". That is a property of the token type, not a transient error,
 * so callers must not treat it as a failure of the work being verified.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2625
 */

const INTEGRATION_FORBIDDEN_PATTERN = /Resource not accessible by integration/i;

/**
 * @param {string} text - stderr/stdout of a failed `gh` call
 * @returns {boolean} true when the token is an integration token that lacks the endpoint
 */
export const isIntegrationForbidden = text => INTEGRATION_FORBIDDEN_PATTERN.test(String(text || ''));

/**
 * Decide whether an issue comment was written by this session's token.
 *
 * An app marker alone identifies neither the current token nor the author.
 * Resolve installation token logins through viewer before matching replies.
 *
 * @param {object} comment - REST issue comment
 * @param {string|string[]|null} currentUser - resolved login or aliases
 * @returns {boolean}
 */
export const isCommentByCurrentIdentity = (comment, currentUser) => {
  const login = comment?.user?.login;
  return typeof login === 'string' && Boolean(login.trim()) && (Array.isArray(currentUser) ? currentUser.includes(login) : login === currentUser);
};

/** The login GitHub shows on comments made with an Actions `GITHUB_TOKEN`. */
export const GITHUB_ACTIONS_BOT_LOGIN = 'github-actions[bot]';

/**
 * Issue #3330: the logins comments of this token appear under.
 *
 * `gh api user` answers 403 "Resource not accessible by integration" for an
 * installation token (the workflow's `GITHUB_TOKEN`, a GitHub App token), so
 * the token's identity is then read from GraphQL `viewer` - `<app-slug>[bot]`
 * for an app - and, inside GitHub Actions, falls back to `github-actions[bot]`.
 * A bot login may be reported without its `[bot]` suffix, so both are matched.
 *
 * @returns {Promise<string[]|null>} null when no identity could be determined
 */
export const resolveCommentAuthorLogins = async ({ $, log = async () => {}, env = process.env, userResult }) => {
  const probe = quietProbe($, { signal: AbortSignal.timeout(10000) });
  const read = async run => {
    try {
      const result = await run;
      const login = result?.code === 0 ? (result.stdout ?? '').toString().trim() : '';
      return login !== 'null' && /^[^\s{}"<>]+$/u.test(login) ? login : '';
    } catch {
      return '';
    }
  };
  const user = await read(userResult ?? probe`gh api user --jq .login`);
  if (user) return [user];
  if (currentHost().name !== 'github') return null;
  const viewer = await read(probe`gh api graphql -f ${'query=query { viewer { login } }'} --jq .data.viewer.login`);
  if (viewer) {
    await log(`🔎 /user is not readable with this token; using its GraphQL identity '${viewer}'`, { verbose: true });
    return viewer.endsWith('[bot]') ? [viewer] : [viewer, `${viewer}[bot]`];
  }
  if (env?.GITHUB_ACTIONS === 'true') {
    await log(`🔎 /user is not readable with this token; assuming the Actions token identity '${GITHUB_ACTIONS_BOT_LOGIN}'`, { verbose: true });
    return [GITHUB_ACTIONS_BOT_LOGIN];
  }
  return null;
};
