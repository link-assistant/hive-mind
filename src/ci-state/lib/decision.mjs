/**
 * Decisions shared by every CI wait loop: when waiting can never produce a
 * CI-verified mergeable state, stop at once and say why.
 *
 * Two such states:
 *  - `actions_disabled`: GitHub Actions is off for the repository and the pull
 *    request would trigger at least one workflow. No run will ever start.
 *  - `ci_approval_required`: a run (or its check) is `action_required` – a
 *    maintainer has to approve it. The AI cannot, and restarting it only
 *    burns tokens.
 *
 * Messages are plain text so the console, the PR comment and Telegram can all
 * show them.
 */

import { ACTIONS_STATES } from '../../lib/github/ci/actions-availability.mjs';

export const CI_STOP_REASONS = Object.freeze({
  ACTIONS_DISABLED: 'actions_disabled',
  RUNNER_CAPACITY: 'ci_runner_capacity',
  APPROVAL_REQUIRED: 'ci_approval_required',
});

const listNames = (names = [], limit = 5) => {
  const unique = [...new Set((names || []).filter(Boolean))];
  if (unique.length === 0) return '';
  const shown = unique.slice(0, limit).join(', ');
  return unique.length > limit ? `${shown} and ${unique.length - limit} more` : shown;
};

/** Text for a repository whose Actions are disabled while the PR would run CI. */
export const buildActionsDisabledMessage = ({ owner, repo, workflowNames = [] } = {}) => {
  const names = listNames(workflowNames);
  return [`GitHub Actions is disabled for ${owner}/${repo}, but this pull request would trigger CI${names ? ` (${names})` : ''}.`, 'Manual action required: a CI-verified mergeable state cannot be reached, so --auto-merge is blocked.', 'Enable GitHub Actions in the repository settings (Settings → Actions → General), or review, test and merge the pull request manually.'].join(' ');
};

/** Text for runs or checks that wait for a maintainer's approval. */
export const buildApprovalRequiredMessage = ({ owner, repo, names = [], urls = [] } = {}) => {
  const list = listNames(names);
  const where = urls.find(Boolean);
  return [`CI on ${owner}/${repo} is waiting for a maintainer to approve the workflow run${list ? ` (${list})` : ''}.`, 'Manual action required: the AI cannot approve workflow runs, so a CI-verified mergeable state cannot be reached and --auto-merge is blocked.', `Approve the run${where ? ` at ${where}` : ' on the Actions tab'}, or review, test and merge the pull request manually.`].join(' ');
};

/** Merge blocker for disabled Actions (getMergeBlockers shape: `details` are display lines). */
export const buildActionsDisabledBlocker = ({ owner, repo, workflowNames = [], probe = null } = {}) => ({
  type: CI_STOP_REASONS.ACTIONS_DISABLED,
  message: buildActionsDisabledMessage({ owner, repo, workflowNames }),
  details: [...(probe?.evidence || [])],
  workflows: [...new Set(workflowNames)],
  source: probe?.source || null,
  terminal: true,
});

const itemUrl = item => item?.html_url || item?.url || item?.workflowRunUrl || null;

/** Merge blocker for `action_required` runs/checks (getMergeBlockers shape: `details` are display lines). */
export const buildApprovalRequiredBlocker = ({ owner, repo, items = [] } = {}) => ({
  type: CI_STOP_REASONS.APPROVAL_REQUIRED,
  message: buildApprovalRequiredMessage({ owner, repo, names: items.map(item => item?.name), urls: items.map(itemUrl) }),
  details: items.map(item => `${item?.name || 'workflow run'}: ${item?.status === 'action_required' ? 'status' : 'conclusion'} action_required${itemUrl(item) ? ` (${itemUrl(item)})` : ''}`),
  runs: items.map(item => ({ provider: item.provider || item.app?.slug || 'github-actions', title: item.title ?? item.output?.title ?? null, sha: item.sha ?? item.head_sha ?? null, name: item?.name || null, status: item?.status || null, conclusion: item?.conclusion ?? null, url: itemUrl(item) })),
  terminal: true,
});

/** Blocker types after which no amount of waiting or restarting helps. */
export const TERMINAL_CI_BLOCKER_TYPES = Object.freeze([CI_STOP_REASONS.ACTIONS_DISABLED, CI_STOP_REASONS.APPROVAL_REQUIRED, CI_STOP_REASONS.RUNNER_CAPACITY]);

/** First blocker that must stop a wait loop, or null. */
export const findTerminalCiBlocker = (blockers = []) => (blockers || []).find(blocker => TERMINAL_CI_BLOCKER_TYPES.includes(blocker?.type)) || null;

/**
 * Can CI ever report on this pull request? Pure.
 *
 * @param {Object} params
 * @param {{ state: string }} params.actions - probeActionsAvailability result
 * @param {{ wouldTrigger: boolean, workflows: Array }|null} params.triggers - analyzeWorkflowFiles result (or null when unknown)
 * @returns {{ reachable: boolean, reason: string|null, workflowNames: string[] }}
 *   `reachable: false` only when Actions is proven disabled and some workflow
 *   would run for the PR. Unknown trigger analysis counts as "would trigger":
 *   when the files cannot be read we cannot rule CI out.
 */
export const assessCiReachability = ({ actions, triggers } = {}) => {
  if (actions?.state !== ACTIONS_STATES.DISABLED) return { reachable: true, reason: null, workflowNames: [] };
  if (triggers && triggers.wouldTrigger === false) return { reachable: true, reason: 'no_workflow_would_run', workflowNames: [] };
  const workflowNames = (triggers?.workflows || []).filter(workflow => workflow?.wouldTrigger !== false).map(workflow => workflow?.name || workflow?.path);
  return { reachable: false, reason: CI_STOP_REASONS.ACTIONS_DISABLED, workflowNames };
};

export default {
  CI_STOP_REASONS,
  TERMINAL_CI_BLOCKER_TYPES,
  buildActionsDisabledMessage,
  buildApprovalRequiredMessage,
  buildActionsDisabledBlocker,
  buildApprovalRequiredBlocker,
  findTerminalCiBlocker,
  assessCiReachability,
};
