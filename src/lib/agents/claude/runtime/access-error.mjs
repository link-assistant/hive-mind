/** Issue #3759: recover access diagnostics when Claude omits its terminal event. */
import { detectSubscriptionError, formatSubscriptionDetectionLine, SUBSCRIPTION_ERROR_KINDS } from '../../../limits/subscription-error.mjs';
import { resolveClaudeUsageLimit } from './usage-limit-sources.mjs';
import { selectClaudeFailureMessage } from './process-exit.mjs';
export { createAuthFailureRetry } from '../../../auth/auth-failure-retry.mjs'; // Issue #4053: re-exported for lib/agents/tools/claude.mjs

/** A terminal result can disclose the hold or complete the earlier assistant diagnosis. */
export const preferClaudeAccessError = (earlier, later) => {
  if (!earlier || !later) return later || earlier;
  const hold = SUBSCRIPTION_ERROR_KINDS.ORGANIZATION_ON_HOLD;
  if (earlier.kind !== later.kind) {
    if (earlier.kind === hold || later.kind === hold) return later.kind === hold ? later : earlier;
    return (!earlier.apiErrorCode && later.apiErrorCode) || (earlier.uncertain && !later.uncertain) ? later : earlier;
  }
  const preferred = later.referenceId || (!earlier.message && later.message) || (earlier.uncertain && !later.uncertain) ? later : earlier;
  return {
    ...preferred,
    apiErrorCode: later.apiErrorCode || earlier.apiErrorCode,
    code: later.apiErrorCode || earlier.apiErrorCode || preferred.code || later.code,
    apiErrorType: later.apiErrorType || earlier.apiErrorType,
    apiErrorStatus: later.apiErrorStatus ?? earlier.apiErrorStatus,
  };
};

export const resolveClaudeAccessError = async ({ lastMessage, evidence, transcript, log = async () => {} } = {}) => {
  const facts = evidence?.snapshot ? evidence.snapshot() : evidence || {};
  const sources = [
    { source: 'last message', message: lastMessage },
    { source: 'stream API error', message: facts.apiErrorText, ...facts.apiErrorMetadata },
    { source: 'session transcript', message: transcript?.found ? transcript.text : null, ...transcript?.apiErrorMetadata },
  ];
  let selected = null;
  await log('🔍 Access-error cross-check:', { verbose: true });
  for (const source of sources) {
    const info = detectSubscriptionError({ ...source, tool: 'claude' });
    await log(`   ${source.source}: ${info ? `kind=${info.kind} code=${info.code || 'n/a'}` : 'no access-error evidence'}`, { verbose: true });
    selected = preferClaudeAccessError(selected, info);
  }
  const response = facts.debugApiError;
  await log(`   SDK response: http=${response?.status || 'n/a'} request_id=${response?.requestId || 'unknown'} transcript=${transcript?.found === true}`, { verbose: true });
  // A 403 says nothing about cancellation by itself. Prefer explicit provider
  // diagnostics, and do not replace a different, readable API error with a guess.
  if (!selected && response?.status === 403 && !facts.apiErrorText && !(transcript?.found && transcript.text)) {
    selected = detectSubscriptionError({
      tool: 'claude',
      errorCode: 'permission_error',
      apiErrorStatus: 403,
      message: `Claude API access denied (HTTP 403). The provider supplied no readable error reason.${response.requestId ? ` Request ID: ${response.requestId}` : ''}`,
    });
    // The HTTP status supplies this classification; no provider error code was emitted.
    selected.code = null;
  }
  return selected;
};

/** Resolve terminal evidence once, sharing the bounded transcript read. */
export const resolveClaudeFailureEvidence = async ({ lastMessage, limitReached, subscriptionError, exitCode, resultSuccessReceived, resultSummary, evidence, tempDir, sessionId, log, authFailureRetry = null, argv = null, waitForRetryDelay }) => {
  lastMessage = selectClaudeFailureMessage({ lastMessage, exitCode, resultSuccessReceived, resultSummary });
  const usageLimit = !subscriptionError || subscriptionError.uncertain ? await resolveClaudeUsageLimit({ lastMessage, evidence, tempDir, sessionId, log }) : null;
  if ((!subscriptionError || subscriptionError.uncertain) && !resultSuccessReceived) {
    const observed = await resolveClaudeAccessError({ lastMessage, evidence, transcript: usageLimit?.transcript, log });
    if (observed?.verifiable && !subscriptionError?.verifiable) await log(formatSubscriptionDetectionLine(observed));
    subscriptionError = preferClaudeAccessError(subscriptionError, observed);
  }
  if (subscriptionError) {
    if (!subscriptionError.verifiable) await log(formatSubscriptionDetectionLine(subscriptionError));
    lastMessage = subscriptionError.message || lastMessage;
    limitReached = false;
  } else if (usageLimit?.isUsageLimit) [limitReached, lastMessage] = [true, usageLimit.message];
  // Issue #4053: a generic `authentication_failed` (e.g. a Cloudflare 403 page during a provider
  // incident) is re-checked by retrying with the session preserved before it stops the run.
  if (subscriptionError?.verifiable && authFailureRetry) {
    const authRetry = await authFailureRetry.retryOrConfirm(subscriptionError, { sessionId, argv, waitForRetryDelay });
    if (authRetry.retry) return { lastMessage, limitReached, subscriptionError, crossCheckedLimit: usageLimit, retryAuth: true };
    subscriptionError = authRetry.subscriptionError;
  }
  return { lastMessage, limitReached, subscriptionError, crossCheckedLimit: usageLimit };
};
