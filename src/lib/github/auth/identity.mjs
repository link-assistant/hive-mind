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
