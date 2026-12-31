/**
 * Placeholder patterns used to detect auto-generated PR content that was not updated by the agent.
 * These patterns match the initial WIP PR created by lib/github/pulls/auto-pr.mjs.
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
