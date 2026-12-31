import { runTemplate } from '../../git-hosting/routing.mjs';
import { isGitHubRetryWrapped } from '../operation-retry.mjs';
import { wrapDollarWithGhRetry } from '../rate-limit.mjs';
import { confirmedCommand } from '../../runtime/exec-receipt.mjs';
import { quietProbe } from '../../runtime/quiet-probe.mjs';
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';
import { reportError } from '../../telemetry/sentry.mjs';

// A close can post the comment before the response is lost. Reconcile with
// an independent read, never by issuing another close.
export async function closeOnFailure({ $: dollar, owner, repo, prNumber, errorType, log }) {
  await log('\n🔒 Auto-closing pull request due to failure...');
  const bounded = runner => quietProbe(runner, { signal: AbortSignal.timeout(30_000) });
  let acknowledged = false;
  try {
    const closeMessage = await sanitizeForPublication(errorType === 'uncaughtException' ? 'Auto-closed due to uncaught exception.' : errorType === 'unhandledRejection' ? 'Auto-closed due to unhandled rejection.' : 'Auto-closed due to execution failure.');
    const close = runTemplate.bind(null, bounded(isGitHubRetryWrapped(dollar) ? dollar.raw : dollar));
    // github-retry-ok: close may already have posted its comment, verify the state below.
    acknowledged = confirmedCommand(await close`gh pr close ${prNumber} --repo ${owner}/${repo} --comment ${closeMessage}`);
  } catch (error) {
    reportError(error, { context: 'close_pr_on_failure', prNumber, owner, repo, operation: 'close_pull_request' });
  }
  if (!acknowledged) await log('⚠️  Close command unconfirmed. Check the failure comment before retrying.', { level: 'warning' });
  try {
    const $ = wrapDollarWithGhRetry(dollar);
    const result = await quietProbe($, { signal: AbortSignal.timeout(30_000) })`gh pr view ${prNumber} --repo ${owner}/${repo} --json number,state`;
    const row = confirmedCommand(result) && JSON.parse(result.stdout.toString());
    if (row?.number === Number(prNumber) && row.state === 'CLOSED') {
      await log(`✅ Verified pull request #${prNumber} is closed.`);
      return true;
    }
  } catch (error) {
    reportError(error, { context: 'verify_close_on_failure', prNumber, owner, repo, operation: 'read_pull_request' });
  }
  await log(`⚠️  Could not verify closure of ${owner}/${repo}#${prNumber}. Check the pull request before retrying.`, { level: 'warning' });
  return false;
}
