/**
 * The auto-generated `[WIP]` pull request content created by solve.auto-pr
 * before the AI has written anything (issue #1162). Kept dependency-free so
 * both the success-path verification (solve.results) and the run-end draft
 * restore (pr-draft-state, issues #3434 / #4261) can use it.
 */

export const PR_TITLE_PLACEHOLDER_PREFIX = '[WIP]';

export const PR_BODY_PLACEHOLDER_PATTERNS = ['_Details will be added as the solution draft is developed..._', '**Work in Progress** - The AI assistant is currently analyzing and implementing the solution draft.', '### 🚧 Status'];

/**
 * Check if PR title still contains auto-generated placeholder content
 * @param {string} title - PR title
 * @returns {boolean} - true if title has placeholder content
 */
export const hasPRTitlePlaceholder = title => {
  return title && title.startsWith(PR_TITLE_PLACEHOLDER_PREFIX);
};

/**
 * Check if PR body still contains auto-generated placeholder content
 * @param {string} body - PR body
 * @returns {boolean} - true if body has placeholder content
 */
export const hasPRBodyPlaceholder = body => {
  return body && PR_BODY_PLACEHOLDER_PATTERNS.some(pattern => body.includes(pattern));
};
