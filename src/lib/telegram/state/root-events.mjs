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
// A wrapper rejection and the API failure share an opaque call ID. Pair
// them even if stderr precedes stdout, retaining neither target nor text.
const observed = new WeakMap();
const snapshots = new WeakMap();
function repeatedSnapshot(logger, line) {
  if (!/getUpdates/i.test(line)) return false;
  const at = /["']?observedAt["']?\s*[:=]\s*["']?([\dTZ.:-]{10,32})/u.exec(line)?.[1];
  if (!at) return false;
  if (!snapshots.has(logger)) snapshots.set(logger, new Set());
  const seen = snapshots.get(logger);
  if (seen.has(at)) return true;
  if (seen.size >= 128) seen.delete(seen.values().next().value);
  seen.add(at);
  return false;
}
function duplicate(logger, line, warning, correlation, attempt) {
  const wrapper = /^\[telegram-send\] (s\d{1,15}) (editMessageText|sendMessage)(?::plainText)? ✗ /.exec(line);
  const id = wrapper?.[1] ?? correlation;
  if (!/^s\d{1,15}$/.test(id)) return false;
  if (!observed.has(logger)) observed.set(logger, new Map());
  const cache = observed.get(logger);
  const key = id + '/' + warning.operation + '/' + warning.reason;
  const now = Date.now();
  const prior = cache.get(key);
  const side = wrapper ? 'wrapper' : 'api';
  if (cache.size >= 512) cache.delete(cache.keys().next().value);
  cache.set(key, { side, at: now, attempt });
  return Boolean(prior && now - prior.at < 60000 && (prior.side !== side || prior.attempt === attempt));
}
function deliveryWarning(line, logger) {
  let data;
  try {
    data = JSON.parse(line.slice(deliveryPrefix.length));
  } catch {
    return; // A fragment cannot establish a transport outcome.
  }
  if (data?.outcome === 'delivered' && ['getChatAdministrators', 'getChatMemberCount'].includes(data.operation) && Number.isSafeInteger(data.attempt) && data.attempt > 1) {
    logger.event('transport_reconciled', { operation: data.operation, recoveredAttempts: data.attempt - 1 });
    return;
  }
  if (!['throttled', 'uneditable', 'refused', 'cancelled', 'unsent', 'uncertain'].includes(data?.outcome)) return;
  const reason = String(data.code);
  const fields = transportFields({ operation: data.operation, reason });
  if (fields.operation && fields.operation === data.operation && fields.reason === reason && !duplicate(logger, line, fields, data.correlation, data.attempt)) return fields;
}

export function observeRootOutput(logger, chunk) {
  for (const line of chunk.split('\n')) {
    if (line.startsWith('[telegram-edit] ')) {
      const match = /^\[telegram-edit\] \{"outcome":"laterEditConfirmed","delayMs":(\d{1,7})\}$/.exec(line);
      if (match && Number(match[1]) <= 3600000) logger.event('transport_reconciled', { operation: 'editMessageText', delayMs: Number(match[1]) });
      continue;
    }
    if (line.startsWith(deliveryPrefix)) {
      const warning = deliveryWarning(line, logger);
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
    if (operation === 'editMessageText' && /message is not modified|unchanged/i.test(result)) continue;
    if (operation && reason && !repeatedSnapshot(logger, line) && !duplicate(logger, line, { operation, reason })) logger.event('transport_warning', { operation, reason });
  }
}
