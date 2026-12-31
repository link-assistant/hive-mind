// Issue #2119: "after 5 we must actually stop (fail + auto-commit on fail
// recovery). So the result will be actually visible." Both auto-restart loops
// record their exhaustion in this shared module, so the run exits non-zero
// instead of reporting success with the blocker still unresolved.
import { getAutoRestartLimitFailure, hasAutoRestartLimitFailure } from '../../automation/auto-restart-exhaustion.mjs';
// Issue #2247 (H3): stopping because two consecutive sessions were identical is
// a failure for the same reason an exhausted budget is - the task is unfinished.
import { getNoProgressFailure, hasNoProgressFailure, REPEATED_CI_FAILURE_STOP_REASON } from '../../sessions/progress.mjs';
// Issue #2301: an AI session that failed inside the auto-restart or watch loop fails the run,
// exactly as a failed first session does.
import { getLoopToolFailure, hasLoopToolFailure } from '../../automation/automation-failure.mjs';
// Issue #3211: a run that changed nothing finishes with ⚠️ and exit 5, not ✅ and 0.
import { reevaluateRunWithoutChanges } from '../../github/comments/session-changes.mjs';
import { CLOSED_ISSUE_HOLD_STATUS, isClosedIssueHold } from '../../github/solve/closed-issue.mjs';
import { emitSolveProgress } from './progress.mjs';
import { getSolveNoChangesExitCode } from './exit-codes.mjs';

export async function finalizeSolveProcess({ tempDir, argv, autoMergeResult, verificationError, developmentLogIncomplete = false, publicationIncomplete = false, limitReached, path, getLogFile, log, closeSentry, logActiveHandles, cleanupTempDirectory, safeExit, formalAiIdleDuties = null, restoreDrafts = null }) {
  const runFinalizationStep = async (label, step) => {
    try {
      await step();
    } catch (error) {
      const message = error?.message || String(error);
      try {
        await log(`⚠️  Finalization step failed (${label}): ${message}`, { level: 'warning' });
      } catch {
        console.warn(`⚠️  Finalization step failed (${label}): ${message}`);
      }
    }
  };

  // Measured before the work directory goes away; a later session (watch, auto-restart) may have made the change after all.
  let withoutChanges = null;
  await runFinalizationStep('session change check', async () => {
    withoutChanges = await reevaluateRunWithoutChanges({ log });
  });
  // The final draft check needs the real checkout. The exit hook still
  // covers early exits and cannot approve an unverified deleted workspace.
  if (restoreDrafts) await runFinalizationStep('draft check', restoreDrafts);
  if (tempDir) await runFinalizationStep('temporary directory cleanup', () => cleanupTempDirectory(tempDir, argv, limitReached));
  // Issue #3282: offload a Formal AI image unused past its window without waiting for the bot.
  await runFinalizationStep('Formal AI idle cleanup', async () => {
    const idleDuties = formalAiIdleDuties ?? (await import('../../formal-ai/maintenance.mjs')).runFormalAiIdleDuties;
    await idleDuties({ log, verbose: argv?.verbose === true });
  });

  await runFinalizationStep('final log reference', async () => {
    // Show final log file reference so users always know where to find the complete log
    if (getLogFile()) {
      const finalLogPath = path.resolve(getLogFile());
      await log(`\n📁 Complete log file: ${finalLogPath}`);
    }
  });

  // Issue #1346: Flush Sentry events before exit.
  // closeSentry() uses a hard Promise.race deadline so it cannot block indefinitely.
  await runFinalizationStep('Sentry close', closeSentry);

  // Issue #1431: Log active handles before draining.
  // Always logged to file and console so future hangs are immediately visible in logs.
  // drainHandles() inside safeExit() will unref/close these before process.exit().
  await runFinalizationStep('active handle diagnostics', () => logActiveHandles(msg => log(msg)));

  const held = argv?.autoMerge && isClosedIssueHold(autoMergeResult);
  const otherBlocker = autoMergeResult?.mergeBlockers?.find(blocker => blocker.reason !== 'issue_closed');
  const mergeStop = argv?.autoMerge && !held && !autoMergeResult?.success ? otherBlocker?.reason || autoMergeResult?.reason || 'not_started' : null;
  const noticeFailed = Boolean(autoMergeResult?.notice?.error);
  const incomplete = [];
  if (mergeStop) incomplete.push(`Auto-merge stopped (${mergeStop.replaceAll('_', ' ')})`);
  if (noticeFailed) incomplete.push('the blocked notice could not be confirmed on GitHub');
  if (developmentLogIncomplete) incomplete.push('Development log publication remains unverified');
  if (publicationIncomplete) incomplete.push('Required session log publication remains unverified');
  if (verificationError) incomplete.push('Result verification was inconclusive');
  if (incomplete.length) {
    emitSolveProgress({ phase: 'finished', decision: 'incomplete', ...(developmentLogIncomplete && { developmentLogIncomplete }), ...(publicationIncomplete && { publicationIncomplete }), mergeStop, noticeFailed, verificationInconclusive: Boolean(verificationError) });
    await log(`⚠️  ${incomplete.join('. ')}`, { level: 'warning' });
  }

  // Issue #2119: an exhausted auto-restart budget is a failure, not a completed run.
  if (hasAutoRestartLimitFailure()) {
    const failure = getAutoRestartLimitFailure();
    await log(`\n❌ Auto-restart limit reached after ${failure.iterationsUsed} iteration${failure.iterationsUsed !== 1 ? 's' : ''} - the blocker was never resolved.`, { level: 'error' });
    await log(failure.committed ? '   Uncommitted work was auto-committed before exit, so the partial result is visible.' : '   No uncommitted work was left to preserve.', { level: 'error' });
    await safeExit(1, 'Auto-restart limit reached');
    return;
  }

  // Issue #2247 (H3): the run stopped early on purpose, with restart budget left
  // over, because repeating an identical session cannot finish the task either.
  if (hasNoProgressFailure()) {
    const failure = getNoProgressFailure();
    const repeatedCi = failure.reason === REPEATED_CI_FAILURE_STOP_REASON; // Issue #2293
    await log(repeatedCi ? `\n❌ Stopped after the same checks failed with the same output ${failure.occurrences} restarts in a row - another restart is unlikely to fix them.` : '\n❌ Stopped after two consecutive AI sessions produced identical results - no restart can make progress.', { level: 'error' });
    await log(failure.committed ? '   Uncommitted work was auto-committed before exit, so the partial result is visible.' : '   No uncommitted work was left to preserve.', { level: 'error' });
    await safeExit(1, repeatedCi ? 'Same CI failure repeated' : 'No progress between sessions');
    return;
  }

  if (hasLoopToolFailure()) {
    const failure = getLoopToolFailure();
    await log(`\n❌ The AI session failed and ${failure.mode ? `\`--${failure.mode}\`` : 'the automation'} stopped (${failure.reason}).`, { level: 'error' });
    if (failure.message) await log(`   ${failure.message}`, { level: 'error' });
    await safeExit(1, `AI session failed (${failure.reason})`);
    return;
  }

  if (incomplete.length) {
    await safeExit(1, incomplete.join('. '), { skipPreExit: true, warning: true });
    return;
  }

  if (withoutChanges) {
    await log(`\n⚠️  Finished without changes: ${withoutChanges.reason}`, { level: 'warning' });
    await safeExit(getSolveNoChangesExitCode(), 'Finished without changes', { skipPreExit: true, warning: true });
    return;
  }

  if (held) {
    emitSolveProgress({ phase: 'finished', decision: 'held', reason: autoMergeResult.reason });
    await log(`ℹ️  ${CLOSED_ISSUE_HOLD_STATUS}`);
  }

  // Issue #1431: safeExit() unrefs handles so the event loop exits naturally, then calls process.exit(0)
  await safeExit(0, 'Process completed');
}
