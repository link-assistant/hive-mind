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
    const operation = operations.exec(line)?.[1];
    const reason = reasonFor(line);
    if (operation && reason) logger.event('transport_warning', { operation, reason });
  }
}
