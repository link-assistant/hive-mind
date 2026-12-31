#!/usr/bin/env node
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';
import { quietProbe } from '../../runtime/quiet-probe.mjs'; // issue #4221: keep read-only probe answers out of the attached log
import { MODEL_ESCALATION_ORDER, DEFAULT_ESCALATE_LOWER, DEFAULT_ESCALATE_UPPER, DEFAULT_ESCALATE_RANGE, DEFAULT_ESCALATE_STEPS, canonicalTier, parseEscalateRange, parseEscalateFrom, normalizeEscalateSteps, buildEscalationPlan, resolveEscalationModel, isEscalateEnabled, resolveEscalationConfig, formatEscalationPlan, supportsModelEscalation } from './escalation-plan.mjs';
export * from './escalation-plan.mjs';
// ─────────────────────────── Orchestrator (I/O) ──────────────────────────────

// Lazy module bindings are set up inside runEscalation so that importing this
// module for its pure helpers (e.g. in tests) does not pull in command-stream,
// the network bootstrap, or other heavy dependencies.

/**
 * Runs escalate restart iterations after the main solve.
 *
 * The first regular solve session already ran with the lowest tier in the plan
 * (see the config-time model override in lib/cli/solve/config.mjs), so escalation
 * continues from plan index 1 onward. Before each restart it re-scans for
 * deferred / unfinished work (the same detector used by keep-working). If no
 * unfinished-work indicators remain, the cheaper model is considered to have
 * succeeded and escalation stops early — we do not waste the more expensive
 * models.
 *
 * @param {object} params
 * @param {string} params.issueUrl
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {string|number} params.issueNumber
 * @param {string|number} params.prNumber
 * @param {string} params.branchName
 * @param {string} params.tempDir
 * @param {string} [params.workspaceTmpDir]
 * @param {object} params.argv - CLI arguments
 * @param {function} params.cleanupClaudeFile - cleanup function
 * @param {string} [params.resultSummary] - AI solution summary from the last session
 * @returns {Promise<{sessionId, anthropicTotalCostUSD, publicPricingEstimate, pricingInfo}|null>}
 */
export const runEscalation = async ({ issueUrl, owner, repo, issueNumber, prNumber, branchName, tempDir, workspaceTmpDir, argv, cleanupClaudeFile, resultSummary }) => {
  const config = resolveEscalationConfig(argv);
  if (!config || !prNumber) {
    return null;
  }

  // Import shared library functions lazily (network bootstrap lives here).
  const lib = await import('../../../lib.mjs');
  const { log, cleanErrorMessage } = lib;

  const tool = argv.tool || 'claude';
  if (!supportsModelEscalation(tool)) {
    await log(`ℹ️  ESCALATE: --escalate supports Claude and Antigravity (current tool: ${tool}). Skipping.`, { level: 'warning' });
    return null;
  }

  if (typeof globalThis.use === 'undefined') {
    await ensureUseM();
  }
  const use = globalThis.use;
  const { $: __rawDollar$ } = await use('command-stream');
  const { wrapDollarWithGhRetry } = await import('../rate-limit.mjs');
  const $ = wrapDollarWithGhRetry(__rawDollar$);

  const restartShared = await import('./restart-shared.mjs');
  const { executeToolIteration, isApiError, isUsageLimitReached } = restartShared;

  const keepWorkingLib = await import('./keep-working.mjs');
  const { collectDeferredWorkSources } = keepWorkingLib;
  const detectLib = await import('./keep-working.detect.mjs');
  const { detectDeferredWorkInSources } = detectLib;

  const { resolveDefaultFallbackModel } = await import('../../../models/index.mjs');

  const sentryLib = await import('../../telemetry/sentry.mjs');
  const { reportError } = sentryLib;

  const { plan } = config;

  await log('');
  await log(`🆙 ESCALATE: ${config.from} → ${config.to} (steps: ${config.steps} working session(s) per tier)`);
  await log(`   Plan: ${formatEscalationPlan(plan)}`);
  await log('   Strategy: solve cheaply first; escalate to a more capable model only while unfinished work remains.');
  await log('');

  // Get PR merge state status for the iterations
  let currentMergeStateStatus = null;
  try {
    // `$` is wrapped via wrapDollarWithGhRetry above (rebound lazily, which keeps
    // this module network-free for tests).
    const prStateResult = await quietProbe($)`gh api repos/${owner}/${repo}/pulls/${prNumber} --jq '.mergeStateStatus'`;
    if (prStateResult.code === 0) {
      currentMergeStateStatus = prStateResult.stdout.toString().trim();
    }
  } catch {
    // Ignore errors getting merge state
  }

  let sessionId;
  let anthropicTotalCostUSD;
  let publicPricingEstimate;
  let pricingInfo;
  let lastResultSummary = resultSummary;
  let consecutiveErrors = 0;
  const MAX_CONSECUTIVE_ERRORS = 3;
  let restartsRun = 0;

  // The first regular solve session = plan index 0. Continue escalating from 1.
  for (let sessionIndex = 1; sessionIndex < plan.length; sessionIndex++) {
    const model = resolveEscalationModel(plan, sessionIndex);
    const previousModel = resolveEscalationModel(plan, sessionIndex - 1);

    // Decide whether the cheaper model already finished. Re-scan the PR
    // description, AI solution summary and changed markdown documents for
    // deferred/unfinished-work indicators (same signal as keep-working).
    let sources = [];
    try {
      sources = await collectDeferredWorkSources({ owner, repo, prNumber, resultSummary: lastResultSummary });
    } catch (error) {
      reportError(error, { context: 'escalate_collect_sources', owner, repo, prNumber, operation: 'collect_sources' });
      await log(`⚠️  ESCALATE: Could not collect sources to evaluate completion: ${cleanErrorMessage(error)}`, { level: 'warning' });
    }
    const detections = detectDeferredWorkInSources(sources);

    if (detections.length === 0) {
      await log(`✅ ESCALATE: No unfinished-work indicators after ${previousModel} session(s). Stopping before escalating to ${model}.`);
      break;
    }

    await log('');
    await log(`🆙 ESCALATE: ${detections.length} unfinished-work indicator(s) remain after ${previousModel}; escalating to ${model} (session ${sessionIndex + 1}/${plan.length}).`);
    for (const detection of detections.slice(0, 10)) {
      await log(`   • [${detection.label}] in ${detection.source}: "${detection.snippet}"`);
    }

    // Sync local branch with remote before each iteration (issue #1572 pattern).
    try {
      const pullResult = await $({ cwd: tempDir })`git pull origin ${branchName} 2>&1`;
      if (pullResult.code === 0) {
        await log(`   Synced local branch ${branchName} from remote`, { verbose: true });
      } else {
        await log(`   Warning: git pull failed (code ${pullResult.code}); continuing with local state`, { level: 'warning' });
      }
    } catch (error) {
      reportError(error, { context: 'escalate_git_pull', branchName, operation: 'git_pull' });
      await log(`   Warning: git pull error: ${cleanErrorMessage(error)}`, { level: 'warning' });
    }

    const feedbackLines = ['', '='.repeat(60), `🆙 ESCALATE MODE — now running on a more capable model (${model}):`, '='.repeat(60), '', `The previous working session(s) used "${previousModel}" but left unfinished work. You are a more capable model. Carefully review what has already been done, then finish every remaining requirement in this single pull request — do not defer, delay, or mark anything as out of scope. Ensure all changes are correct, consistent, validated, tested and that all CI/CD checks pass.`, ''];

    const fallbackModel = resolveDefaultFallbackModel(tool, model) || undefined;

    const iterationResult = await executeToolIteration({
      issueUrl,
      owner,
      repo,
      issueNumber,
      prNumber,
      branchName,
      tempDir,
      workspaceTmpDir,
      mergeStateStatus: currentMergeStateStatus,
      feedbackLines,
      argv: {
        ...argv,
        // Escalate to the next tier for this iteration.
        model,
        fallbackModel,
        // Reinforce the "finish everything now" guidance in the system prompt.
        promptEnsureAllRequirementsAreMet: true,
        // Prevent recursive escalation inside the restart iteration.
        escalate: undefined,
        escalateFrom: undefined,
      },
    });

    restartsRun++;

    if (iterationResult) {
      if (iterationResult.sessionId) sessionId = iterationResult.sessionId;
      if (iterationResult.anthropicTotalCostUSD) anthropicTotalCostUSD = iterationResult.anthropicTotalCostUSD;
      if (iterationResult.publicPricingEstimate) publicPricingEstimate = iterationResult.publicPricingEstimate;
      if (iterationResult.pricingInfo) pricingInfo = iterationResult.pricingInfo;
      lastResultSummary = iterationResult.resultSummary || iterationResult.result || lastResultSummary;
    }

    if (isUsageLimitReached(iterationResult)) {
      await log('🛑 ESCALATE: Usage limit reached during restart. Stopping escalate loop.');
      break;
    }
    if (isApiError(iterationResult)) {
      consecutiveErrors++;
      await log(`⚠️  ESCALATE: API error during ${model} restart (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS} consecutive).`, { level: 'warning' });
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        await log('🛑 ESCALATE: Too many consecutive errors. Stopping escalate loop.');
        break;
      }
    } else {
      consecutiveErrors = 0;
    }

    await log(`✅ ESCALATE: ${model} session complete (${sessionIndex + 1}/${plan.length})`);
    await log('');
  }

  // Clean up CLAUDE.md/.gitkeep after restarts
  try {
    await cleanupClaudeFile(tempDir, branchName, null, argv);
  } catch (error) {
    reportError(error, { context: 'escalate_cleanup', branchName, operation: 'cleanup_claude_file' });
  }

  if (restartsRun === 0) return null;
  return { sessionId, anthropicTotalCostUSD, publicPricingEstimate, pricingInfo };
};

export default {
  MODEL_ESCALATION_ORDER,
  DEFAULT_ESCALATE_LOWER,
  DEFAULT_ESCALATE_UPPER,
  DEFAULT_ESCALATE_RANGE,
  DEFAULT_ESCALATE_STEPS,
  canonicalTier,
  parseEscalateRange,
  parseEscalateFrom,
  normalizeEscalateSteps,
  buildEscalationPlan,
  resolveEscalationModel,
  isEscalateEnabled,
  resolveEscalationConfig,
  formatEscalationPlan,
  runEscalation,
};
