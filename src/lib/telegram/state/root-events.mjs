// Keep transport failures visible even when structured event logging omits
// console warnings. Store only the operation and allowlisted observations.
const operations = /\b(getUpdates|editMessageText|sendMessage|getChatAdministrators|getChatMemberCount|deleteWebhook|host-metrics|docker stats)\b/i;
const errors = /\b(ECONNRESET|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|AbortError|SIGTERM|EPIPE|ENOSPC|429|409|401|502|503|504|timeout|timed out|message is not modified|socket hang up|unavailable|aborted)\b/i;
const reasonFor = text => errors.exec(text)?.[1] || /\bfailed\b/i.exec(text)?.[0];
export function transportFields(data) {
  if (typeof data?.operation !== 'string' || typeof data?.reason !== 'string') return {};
  const operation = operations.exec(data.operation)?.[1];
  const reason = reasonFor(data.reason);
  return operation && reason ? { operation, reason } : {};
}

export function observeRootOutput(logger, chunk) {
  for (const line of chunk.split('\n')) {
    // A request preview contains arbitrary user text and numeric identifiers.
    // Only classify the transport result, including structured HTTP failures.
    const result = line.replace(/\b(?:text|payload|body|caption)=.*/i, '').replace(/"(?:[^"\\]|\\.)*"/g, '');
    if (/→|✓ delivered|\bsuccess(?:ful)?\b/i.test(result)) continue;
    const operation = operations.exec(result)?.[1];
    const reason = reasonFor(result.replace(/\b(?:message|chat|topic|thread|chars|bytes|attempt|id)=\S+/gi, ''));
    if (/^\d+$/.test(reason) && !/\b(?:HTTP|status|error(?:_code)?|failed|retry|too many requests|conflict)\b|✗|❌/i.test(result)) continue;
    if (operation && reason) logger.event('transport_warning', { operation, reason });
  }
}
