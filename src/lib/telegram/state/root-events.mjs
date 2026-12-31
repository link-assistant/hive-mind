// Keep transport failures visible even when structured event logging omits
// console warnings. Store only the operation and allowlisted observations.
const operations = /\b(getUpdates|editMessageText|sendMessage|getChatAdministrators|getChatMemberCount|deleteWebhook|host-metrics|docker stats)\b/i;
const errors = /\b(ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|AbortError|TimeoutError|SIGTERM|EPIPE|ENOSPC|429|409|400|401|403|404|500|502|503|504|timeout|timed out|message is not modified|socket hang up|unavailable|aborted)\b/i;
const reasonFor = text => errors.exec(text)?.[1] || /\bfailed\b/i.exec(text)?.[0];
export function transportFields(data) {
  if (typeof data?.operation !== 'string' || typeof data?.reason !== 'string') return {};
  const operation = operations.exec(data.operation)?.[1];
  const reason = reasonFor(data.reason);
  return operation && reason ? { operation, reason } : {};
}

// recordDelivery emits a separate structured line. Free-text scanning
// strips its quoted fields and can misclassify a correlation ID as a code.
const deliveryPrefix = '[telegram-delivery] ';
function deliveryWarning(line) {
  let data;
  try {
    data = JSON.parse(line.slice(deliveryPrefix.length));
  } catch {
    return; // A fragment cannot establish a transport outcome.
  }
  if (!['throttled', 'uneditable', 'refused', 'cancelled', 'unsent', 'uncertain'].includes(data?.outcome)) return;
  const reason = String(data.code);
  const fields = transportFields({ operation: data.operation, reason });
  if (fields.operation && fields.operation === data.operation && fields.reason === reason) return fields;
}

export function observeRootOutput(logger, chunk) {
  for (const line of chunk.split('\n')) {
    if (line.startsWith(deliveryPrefix)) {
      const warning = deliveryWarning(line);
      if (warning) logger.event('transport_warning', warning);
      continue;
    }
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
