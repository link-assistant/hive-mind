#!/usr/bin/env node
import { ensureUseM } from './use-m-bootstrap.lib.mjs';

/**
 * Pre-flight checks that run before the --auto-merge / --auto-restart-until-mergeable
 * watch loop is entered: mode detection, base-branch guard, fork detection and
 * merge-permission verification.
 *
 * Extracted from solve.auto-merge.lib.mjs (issue #1593) to keep that file under the
 * 1350-line advisory threshold while the issue #2182 guard rails were added. Same
 * pattern as solve.auto-merge-attempt.lib.mjs (issue #2144).
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1593
 */

if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const use = globalThis.use;

const { $: __rawDollar$ } = await use('command-stream');
import { wrapDollarWithGhRetry } from './github-rate-limit.lib.mjs';
const $ = wrapDollarWithGhRetry(__rawDollar$);

const lib = await import('./lib.mjs');
const { log, formatAligned } = lib;

import { checkMergePermissions } from './github-merge.lib.mjs';
import { reportAutomationStop } from './automation-stop-reporting.lib.mjs';
const { AUTO_MERGE_BLOCKED_MARKER, markMonitoringEnded } = await import('./tool-comments.lib.mjs');
import { ensurePullRequestBaseBranch } from './solve.pr-base-guard.lib.mjs';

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
  const notice = await reportAutomationStop({ $, owner, repo, targetNumber: prNumber, reason, mode: 'auto-merge', message, body, signature: body, verbose: argv.verbose, log });
  return { success: false, reason, error: message, mergeBlockers: [{ reason, message }], notice };
};

export const checkAutoMergeAccess = async params => {
  const { owner, repo, argv } = params;
  const { canMerge, permission, error } = await checkMergePermissions(owner, repo, argv.verbose);
  if (canMerge) return null;
  if (error) return stopAutoMerge(params, 'permission_check_unavailable', `the permission check is temporarily unavailable. Retry once GitHub responds. ${error}`);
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
    return { stop: true, result: await stopAutoMerge(params, 'base_branch_guard_failed', `the base branch check failed. ${error.message}`) };
  }

  if (isAutoMerge) {
    if (argv.fork) return { stop: true, result: await stopAutoMerge(params, 'fork_no_write_access', 'this PR was created from a fork without write access to the target repository. A maintainer has to merge it.') };
    const blocked = await checkAutoMergeAccess(params);
    if (blocked) return { stop: true, result: blocked };
  }

  // --auto-merge implies --auto-restart-until-mergeable
  if (isAutoMerge) {
    argv.autoRestartUntilMergeable = true;
  }

  return { stop: false };
};

export default { runAutoMergePreflight };
