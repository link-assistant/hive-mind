/**
 * Can CI ever report on this pull request? The I/O half of decision.mjs:
 * probes GitHub Actions availability and, only when it is disabled, reads the
 * workflow files and the pull request to decide whether any workflow would
 * run for it.
 *
 * Every dependency is injectable so the tests replay real cases offline.
 */

import { ACTIONS_STATES, probeActionsAvailability } from '../../lib/github/ci/actions-availability.mjs';
import { assessCiReachability, buildActionsDisabledBlocker, buildApprovalRequiredBlocker } from './decision.mjs';
import { matchesHead, providerOf } from './provider.mjs';
import { isApprovalRequired, splitRunsByRelevance } from './states.mjs';

const loadSignals = async () => import('../../lib/github/merge/ci-signals.mjs');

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
  const matchesRevision = prNumber == null || (prContext?.headSha && (!sha || prContext.headSha === sha));
  const complete = matchesRevision && !prTriggers?.lookupFailed && Array.isArray(prTriggers?.workflows) && prTriggers.hasPRTriggers === Boolean(prTriggers.workflows.length) && prTriggers.workflows.every(workflow => workflow?.name);
  const triggers = complete ? { wouldTrigger: prTriggers.hasPRTriggers, workflows: prTriggers.workflows.map(workflow => ({ name: workflow.name, wouldTrigger: true })) } : null;
  const reachability = assessCiReachability({ actions, triggers });
  const blocker = reachability.reachable ? null : buildActionsDisabledBlocker({ owner, repo, workflowNames: reachability.workflowNames, probe: actions });
  if (log && !blocker) log(`GitHub Actions is disabled for ${owner}/${repo}, but no workflow would run for this pull request (${(prTriggers?.skippedWorkflows || []).map(workflow => `${workflow.name}: ${workflow.reasons.join(', ')}`).join('; ') || 'no PR/push triggers'})`);
  return { blocker, actions, triggers: prTriggers, prContext };
};

const STARTED_RUN_STATUSES = new Set(['in_progress', 'completed']);

/**
 * Can any PR check still appear for this commit, or must a wait loop stop now?
 * The one decision every CI waiter shares:
 *   1. a workflow run or check of the pull request (never an out-of-band
 *      dispatch/schedule run) waits for a maintainer → `ci_approval_required`;
 *   2. no run of the pull request has started and GitHub Actions is disabled
 *      for a pull request that would trigger CI → `actions_disabled`.
 * Out-of-band runs are only reported: they are not part of the PR merge state.
 *
 * @param {Object} params
 * @param {Array} [params.runs] - workflow runs for the commit (getWorkflowRunsForSha shape)
 * @param {Array} [params.approvalChecks] - check runs reporting action_required
 * @param {boolean} [params.probeActions=true] - false skips the Actions probe (approval only)
 * @param {Object} [params.deps] - { assessActions, ...assessActionsForPullRequest deps }
 * @returns {Promise<{ blocker: Object|null, relevantRuns: Array, outOfBandRuns: Array, actions: Object|null }>}
 */
export const findTerminalCommitCiBlocker = async ({ owner, repo, prNumber = null, sha = null, runs = [], approvalChecks = [], probeActions = true, verbose = false, deps = {} } = {}) => {
  const { relevant, outOfBand } = splitRunsByRelevance((runs || []).filter(run => matchesHead(run, sha)));
  const outOfBandSuites = new Set(outOfBand.filter(run => run?.checkSuiteId != null).map(run => String(run.checkSuiteId)));
  const checks = (approvalChecks || []).filter(check => providerOf(check) === 'github-actions' && isApprovalRequired(check) && matchesHead(check, sha)).filter(check => check?.checkSuiteId == null || !outOfBandSuites.has(String(check.checkSuiteId)));
  const checkSuites = new Set(checks.filter(check => check?.checkSuiteId != null).map(check => String(check.checkSuiteId)));
  const approvalRuns = relevant.filter(run => isApprovalRequired(run) && (run?.checkSuiteId == null || !checkSuites.has(String(run.checkSuiteId))));
  const approvalItems = [...checks, ...approvalRuns];
  const result = { blocker: null, relevantRuns: relevant, outOfBandRuns: outOfBand, actions: null };
  if (approvalItems.length > 0) return { ...result, blocker: buildApprovalRequiredBlocker({ owner, repo, items: approvalItems }) };
  if (!probeActions || relevant.some(run => STARTED_RUN_STATUSES.has(run?.status))) return result;
  const assess = deps.assessActions || assessActionsForPullRequest;
  const assessment = await assess({ owner, repo, prNumber, sha, runs: [...relevant, ...outOfBand], verbose, deps });
  return { ...result, blocker: assessment?.blocker || null, actions: assessment?.actions || null };
};

export default { assessActionsForPullRequest, findTerminalCommitCiBlocker };
