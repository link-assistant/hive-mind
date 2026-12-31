#!/usr/bin/env node
import { confirmedCommand } from '../../runtime/exec-receipt.mjs';
import { commandOutput } from '../../runtime/errors/transient-errors.mjs';
import { promptText } from '../../prompts/prompt-text.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';

/**
 * Finalize module for solve.mjs
 * After the main solve completes, restarts the AI tool N times with a
 * requirements-check prompt to verify all requirements are met.
 *
 * Extracted from solve.mjs to keep files under 1500 lines.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1383
 */

// Check if use is already defined globally (when imported from solve.mjs)
// If not, fetch it (when running standalone)
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const use = globalThis.use;

// Use command-stream for consistent $ behavior across runtimes
const { $: __rawDollar$ } = await use('command-stream');
import { wrapDollarWithGhRetry } from '../rate-limit.mjs';
const $ = wrapDollarWithGhRetry(__rawDollar$);
// Import shared library functions
const lib = await import('../../../lib.mjs');
const { log, cleanErrorMessage } = lib;

// Import shared restart utilities
import * as restartShared from './restart-shared.mjs';
const { executeToolIteration } = restartShared;

// Issue #1763: Re-verify PR ↔ issue link after every finalize iteration so a
// PR body that the AI rewrote without a closing keyword does not survive past
// the last requirements-check.
import * as resultsLib from './results.mjs';
import { quietProbe } from '../../runtime/quiet-probe.mjs'; // issue #4221: keep read-only probe answers out of the attached log
const { ensurePullRequestIssueLink } = resultsLib;

const sentryLib = await import('../../telemetry/sentry.mjs');
const { reportError } = sentryLib;

/**
 * Runs finalize requirements-check iterations after the main solve.
 *
 * @param {object} params
 * @param {string} params.issueUrl
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {string|number} params.issueNumber
 * @param {string|number} params.prNumber
 * @param {string} params.branchName
 * @param {string} params.tempDir
 * @param {object} params.argv - CLI arguments
 * @param {function} params.cleanupClaudeFile - cleanup function
 * @returns {Promise<{sessionId, anthropicTotalCostUSD, publicPricingEstimate, pricingInfo}|null>}
 */
export const runAutoEnsureRequirements = async ({ issueUrl, owner, repo, issueNumber, prNumber, branchName, tempDir, argv, cleanupClaudeFile }) => {
  const finalizeCount = argv.finalize;
  if (!finalizeCount || finalizeCount <= 0 || !prNumber) {
    return null;
  }

  await log('');
  await log(`🔍 FINALIZE: Starting ${finalizeCount} requirements-check restart(s)`);
  await log('   Will restart the AI tool to verify all requirements are met');
  await log('');

  // Get PR merge state status for the iterations
  let currentMergeStateStatus = null;
  try {
    const prStateResult = await quietProbe($)`gh pr view ${prNumber} --repo ${owner}/${repo} --json mergeStateStatus --jq .mergeStateStatus`;
    if (confirmedCommand(prStateResult)) {
      currentMergeStateStatus = prStateResult.stdout.toString().trim() || null;
    }
  } catch {
    // Ignore errors getting merge state
  }

  let sessionId;
  let anthropicTotalCostUSD;
  let publicPricingEstimate;
  let pricingInfo;

  // Use --finalize-model if provided, otherwise fall back to --model
  const finalizeModel = argv.finalizeModel || argv.model;

  for (let ensureIteration = 1; ensureIteration <= finalizeCount; ensureIteration++) {
    await log(`🔄 FINALIZE iteration ${ensureIteration}/${finalizeCount}: Restarting to verify requirements...`);

    // Issue #1572: Sync local branch with remote before each finalize iteration
    const pullResult = await $({ cwd: tempDir })`git pull origin ${branchName} 2>&1`;
    if (confirmedCommand(pullResult)) {
      await log(`   Synced local branch ${branchName} from remote`, { verbose: true });
    } else {
      throw new Error(`git pull failed (code ${pullResult.code}): ${commandOutput(pullResult) || 'no output'}`);
    }

    const ensureFeedbackLines = ['', '='.repeat(60), promptText('prompt.templates.solve-auto-ensure.runAutoEnsureRequirements.text1'), '='.repeat(60), '', promptText('prompt.templates.solve-auto-ensure.runAutoEnsureRequirements.text2'), ''];

    const ensureResult = await executeToolIteration({
      issueUrl,
      owner,
      repo,
      issueNumber,
      prNumber,
      branchName,
      tempDir,
      mergeStateStatus: currentMergeStateStatus,
      feedbackLines: ensureFeedbackLines,
      argv: {
        ...argv,
        // Override model with finalize-model for this iteration
        model: finalizeModel,
        // Enable prompt-ensure only during finalize cycle (not the first regular run)
        promptEnsureAllRequirementsAreMet: true,
        // Prevent recursive finalize
        finalize: 0,
      },
    });

    // Update session data from finalize restart
    if (ensureResult) {
      if (ensureResult.sessionId) sessionId = ensureResult.sessionId;
      if (ensureResult.anthropicTotalCostUSD) anthropicTotalCostUSD = ensureResult.anthropicTotalCostUSD;
      if (ensureResult.publicPricingEstimate) publicPricingEstimate = ensureResult.publicPricingEstimate;
      if (ensureResult.pricingInfo) pricingInfo = ensureResult.pricingInfo;
    }

    // Issue #1763: Re-verify the PR body contains a closing keyword for the
    // issue after every finalize iteration. The AI agent can rewrite the PR
    // description mid-session and any iteration may end up being the last
    // one, so this check cannot be deferred to the top-level verifyResults
    // path.
    if (prNumber && issueNumber && owner && repo) {
      try {
        await log('🔗 Verifying PR issue link after finalize iteration...');
        await ensurePullRequestIssueLink({
          prNumber,
          issueNumber,
          owner,
          repo,
          argv,
        });
      } catch (issueLinkError) {
        reportError(issueLinkError, {
          context: 'ensure_pr_issue_link_finalize_iteration',
          prNumber,
          owner,
          repo,
          ensureIteration,
          operation: 'ensure_pr_issue_link',
        });
        await log(`⚠️  PR issue link check error: ${cleanErrorMessage(issueLinkError)}`, { level: 'warning' });
      }
    }

    if (ensureResult?.success !== true || ensureResult.errorDuringExecution || ensureResult.limitReached) throw new Error(`FINALIZE iteration ${ensureIteration} did not complete successfully`);
    await log(`✅ FINALIZE iteration ${ensureIteration}/${finalizeCount} complete`);
    await log('');
  }

  // Clean up CLAUDE.md/.gitkeep after ensure restarts
  await cleanupClaudeFile(tempDir, branchName, null, argv);

  return { sessionId, anthropicTotalCostUSD, publicPricingEstimate, pricingInfo };
};

export default { runAutoEnsureRequirements };
