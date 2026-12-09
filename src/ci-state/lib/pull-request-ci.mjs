/**
 * Can CI ever report on this pull request? The I/O half of decision.mjs:
 * probes GitHub Actions availability and, only when it is disabled, reads the
 * workflow files and the pull request to decide whether any workflow would
 * run for it.
 *
 * Every dependency is injectable so the tests replay real cases offline.
 */

import { ACTIONS_STATES, probeActionsAvailability } from './actions-availability.mjs';
import { assessCiReachability, buildActionsDisabledBlocker } from './decision.mjs';

const loadSignals = async () => import('../../github-merge-ci-signals.lib.mjs');

/**
 * @param {Object} params
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number|null} [params.prNumber] - without it, any workflow with a PR/push trigger counts
 * @param {string|null} [params.sha] - ref to read the workflow files at (PR head SHA)
 * @param {Array} [params.runs] - HEAD workflow runs (a queued one helps the web probe)
 * @param {boolean} [params.verbose]
 * @param {Object} [params.deps] - { probe, getPullRequestTriggerContext, checkWorkflowsHavePRTriggers }
 * @returns {Promise<{ blocker: Object|null, actions: Object, triggers: Object|null, prContext: Object|null }>}
 */
export const assessActionsForPullRequest = async ({ owner, repo, prNumber = null, sha = null, runs = [], verbose = false, deps = {} } = {}) => {
  const log = verbose ? message => console.log(`[VERBOSE] ${message}`) : null;
  const probe = deps.probe || (params => probeActionsAvailability({ ...params, log }));
  const actions = await probe({ owner, repo, runs });
  if (actions?.state !== ACTIONS_STATES.DISABLED) return { blocker: null, actions, triggers: null, prContext: null };

  const signals = deps.getPullRequestTriggerContext && deps.checkWorkflowsHavePRTriggers ? null : await loadSignals();
  const getContext = deps.getPullRequestTriggerContext || signals.getPullRequestTriggerContext;
  const checkTriggers = deps.checkWorkflowsHavePRTriggers || signals.checkWorkflowsHavePRTriggers;
  const prContext = prNumber != null ? await getContext(owner, repo, prNumber, verbose) : null;
  const ref = sha || prContext?.headSha || null;
  const prTriggers = await checkTriggers(owner, repo, verbose, ref, prContext);
  // A failed lookup cannot rule CI out: assume the pull request would trigger it.
  const triggers = prTriggers?.lookupFailed ? null : { wouldTrigger: Boolean(prTriggers?.hasPRTriggers), workflows: (prTriggers?.workflows || []).map(workflow => ({ name: workflow.name, wouldTrigger: true })) };
  const reachability = assessCiReachability({ actions, triggers });
  const blocker = reachability.reachable ? null : buildActionsDisabledBlocker({ owner, repo, workflowNames: reachability.workflowNames, probe: actions });
  if (log && !blocker) log(`GitHub Actions is disabled for ${owner}/${repo}, but no workflow would run for this pull request (${(prTriggers?.skippedWorkflows || []).map(workflow => `${workflow.name}: ${workflow.reasons.join(', ')}`).join('; ') || 'no PR/push triggers'})`);
  return { blocker, actions, triggers: prTriggers, prContext };
};

export default { assessActionsForPullRequest };
