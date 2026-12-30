#!/usr/bin/env node
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';

/**
 * Pre-flight checks that run before the --auto-merge / --auto-restart-until-mergeable
 * watch loop is entered: mode detection, base-branch guard, fork detection and
 * merge-permission verification.
 *
 * Extracted from lib/github/merge/auto-merge.mjs (issue #1593) to keep that file under the
 * 1350-line advisory threshold while the issue #2182 guard rails were added. Same
 * pattern as lib/github/merge/auto-merge-attempt.mjs (issue #2144).
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1593
 */

if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const use = globalThis.use;

const { $: __rawDollar$ } = await use('command-stream');
import { wrapDollarWithGhRetry } from '../rate-limit.mjs';
const $ = wrapDollarWithGhRetry(__rawDollar$);

const lib = await import('../../../lib.mjs');
const { log, formatAligned } = lib;

import { reconcileNotice } from './reconcile-notice.mjs';
import { networkFailure } from '../../network/policy.mjs';
import { hasNetworkEof } from '../../runtime/errors/transient-errors.mjs';
import { checkMergePermissions } from './merge.mjs';
import { reportAutomationStop } from '../../automation/automation-stop-reporting.mjs';
const { AUTO_MERGE_BLOCKED_MARKER, markMonitoringEnded, postTrackedComment } = await import('../comments/tool-comments.mjs');
import { ensurePullRequestBaseBranch } from '../pulls/pr-base-guard.mjs';

/**
 * Issue #2492: this notice is posted before CI, conflicts or the diff are
 * checked, so it must not claim the PR is "ready to be merged". It also used the
 * "Ready to merge" signature, which hid the real readiness comment later on.
 */
export const buildManualMergeNotice = reason => `## ⚠️ ${AUTO_MERGE_BLOCKED_MARKER}\n\nAuto-merge (\`--auto-merge\`) cannot merge this pull request because ${reason}`;

/**
 * Issue #1323: notify the maintainer on the pull request that auto-merge was
 * requested but cannot be performed, without posting the same comment twice.
 */
const stopAutoMerge = async ({ owner, repo, prNumber, argv }, reason, message) => {
  const body = buildManualMergeNotice(message);
  const prior = await reconcileNotice(postTrackedComment, { $, owner, repo, targetNumber: prNumber, body });
  if (prior?.ok === false) await log('Could not verify the existing preflight notice. Check the PR conversation before retrying.', { level: 'warning' });
  const notice = prior ? { posted: prior.ok && !prior.skipped, reason, ...(prior.skipped && { skipped: prior.skipped }), ...(!prior.ok && { error: 'notice_unverified' }) } : await reportAutomationStop({ $, owner, repo, targetNumber: prNumber, verifyReceipt: true, reason, mode: 'auto-merge', message, body, signature: body, verbose: argv.verbose, log });
  return { success: false, reason, error: message, mergeBlockers: [{ reason, message }], notice };
};

export const checkAutoMergeAccess = async params => {
  const { owner, repo, argv } = params;
  const { canMerge, permission, error } = await checkMergePermissions(owner, repo, argv.verbose);
  if (canMerge) return null;
  if (error) {
    const failure = networkFailure(new Error(error), { cli: true });
    const detail = hasNetworkEof(error) ? 'EOF' : failure.code;
    const action = failure.retry ? 'temporarily unavailable. Retry once the provider responds.' : 'unavailable. Check repository access and retry.';
    return stopAutoMerge(params, 'permission_check_unavailable', `the permission check is ${action} (${detail})`);
  }
  return stopAutoMerge(params, 'insufficient_permissions', `the authenticated user lacks write access to \`${owner}/${repo}\` (current permission: \`${permission}\`). A maintainer has to merge it.`);
};

/**
 * Run every check that can stop auto-merge before the watch loop starts.
 *
 * @param {Object} params - the same params object `startAutoRestartUntilMergeable` receives
 * @returns {Promise<{stop: boolean, result?: (Object|null)}>} `stop: true` means the
 *   caller must return `result` immediately instead of entering the watch loop.
 */
export const runAutoMergePreflight = async params => {
  const { argv, owner, repo, prNumber } = params;
  markMonitoringEnded();
  if (argv.verbose) await log('Auto-merge preflight monitoring active=false', { verbose: true });
  const isAutoMerge = argv.autoMerge || false;
  const isAutoRestartUntilMergeable = argv.autoRestartUntilMergeable || false;

  if (!isAutoMerge && !isAutoRestartUntilMergeable) {
    return { stop: true, result: null }; // Neither mode enabled
  }

  if (!prNumber) {
    await log('');
    await log(formatAligned('⚠️', 'Auto-restart-until-mergeable:', 'Requires a pull request'));
    await log(formatAligned('', 'Note:', 'This mode only works with existing PRs', 2));
    return { stop: true, result: isAutoMerge ? { success: false, reason: 'missing_pull_request' } : null };
  }

  try {
    await ensurePullRequestBaseBranch({ owner, repo, prNumber, argv, log, formatAligned, $, onMismatch: isAutoMerge ? 'throw' : 'restore', operation: isAutoMerge ? 'auto-merge' : 'auto-restart-until-mergeable' });
  } catch (error) {
    if (!isAutoMerge) throw error;
    return { stop: true, result: await stopAutoMerge(params, 'base_branch_guard_failed', `the base branch check failed (${networkFailure(error, { cli: true }).code}). Confirm the requested branch and repository access before retrying.`) };
  }

  if (isAutoMerge) {
    if (argv.fork) return { stop: true, result: await stopAutoMerge(params, 'fork_no_write_access', 'this PR was created from a fork without write access to the target repository. A maintainer has to merge it.') };
    const blocked = await checkAutoMergeAccess(params);
    if (blocked) return { stop: true, result: blocked };
    argv.autoRestartUntilMergeable = true;
  }

  return { stop: false };
};

export default { runAutoMergePreflight };
