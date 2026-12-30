import { parseSessionPull } from './session-own-pr.mjs';
import { withTarget } from '../../git-hosting/context.mjs';
import { ghJson, runLinkGh } from '../issues/issue-link-verification.mjs';
import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';

/**
 * Resolve the externally visible state of a pull request.
 *
 * Require a matching repository, pull number, commit and consistent merge
 * evidence before a detached session can abandon recovery.
 *
 * @param {string|null} pullRequestUrl
 * @param {Object} [options]
 * @param {Function} [options.lookupPullRequestState] - Test/application override
 * @param {boolean} [options.verbose]
 * @returns {Promise<{merged:boolean, mergedAt:string|null, state:string|null}|null>}
 */
export async function resolvePullRequestState(pullRequestUrl, { lookupPullRequestState = null, verbose = false, run = runLinkGh } = {}) {
  if (!pullRequestUrl) return null;
  if (typeof lookupPullRequestState === 'function') {
    return (await lookupPullRequestState(pullRequestUrl)) || null;
  }

  const target = parseSessionPull(pullRequestUrl);
  if (!target) {
    if (verbose) console.log('[VERBOSE] Cannot resolve PR state for unrecognized URL');
    return null;
  }
  const { owner, repo, number, provider } = target;
  try {
    const row = await withTarget(target, () => ghJson(run, ['pr', 'view', String(number), '--repo', owner + '/' + repo, '--json', 'url,number,state,headRefOid,mergedAt']));
    const actual = parseSessionPull(row?.url);
    const equal = (a, b) => (provider === 'github' ? a.toLowerCase() === b.toLowerCase() : a === b);
    if (row?.error || actual?.provider !== provider || !equal(actual.owner, owner) || !equal(actual.repo, repo) || actual.number !== number || row.number !== number) throw new Error('Mismatched PR identity');
    const { headRefOid: headSha, mergedAt, state } = row;
    const merged = state === 'MERGED';
    if (!['OPEN', 'CLOSED', 'MERGED'].includes(state) || typeof headSha !== 'string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(headSha) || (row.merged !== undefined && row.merged !== merged)) throw new Error('Incomplete PR state');
    if (merged ? typeof mergedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(mergedAt) || !Number.isFinite(Date.parse(mergedAt)) : mergedAt !== null) throw new Error('Inconsistent merge timestamp');
    return { headSha, merged, mergedAt, state: merged ? 'closed' : state.toLowerCase() };
  } catch (error) {
    if (verbose) console.log('[VERBOSE] Pull request state lookup failed for ' + owner + '/' + repo + '#' + number + ': ' + sanitizeCredentialText(error instanceof SyntaxError ? 'Invalid response JSON' : error?.message || 'Unknown failure').slice(0, 500));
    return null;
  }
}

export async function resolveFailedSessionPullRequestState({ pullRequestUrl, outcome, killEvidence = false, lookupPullRequestState = null, verbose = false, sessionName = 'unknown', exitCode = null, status = null, logPath = null } = {}) {
  // Issue #2498: a killed session, or a successful one that saw a container OOM
  // event, is checked too — once its pull request is merged the work is done,
  // so nothing may be recovered or reported as a recovery after the merge.
  if (!pullRequestUrl || !(outcome?.failed || outcome?.killed || killEvidence)) return null;
  const state = await resolvePullRequestState(pullRequestUrl, { lookupPullRequestState, verbose });
  if (verbose && state) {
    console.log(`[VERBOSE] Completion evidence for ${sessionName}: exitCode=${exitCode}, status=${status || 'unknown'}, pullRequest=${pullRequestUrl}, merged=${state.merged}, mergedAt=${state.mergedAt || 'unknown'}, logPath=${logPath || 'unknown'}`);
  }
  return state;
}
