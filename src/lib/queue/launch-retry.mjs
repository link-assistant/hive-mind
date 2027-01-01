import { historyDiagnosis, startupEvidence } from '../cli/tasks/launch-failure.mjs';

// Validate both the originating preparation result and its persisted projection.
// Older histories record the operator-auth readlink race without its syscall.
function retryable(stage, code) {
  if (!startupEvidence({ stage, code })?.stage) return false;
  if (code === 'EINVAL') return stage === 'operator-auth';
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') return stage === 'sqlite-fork';
  return ['EAGAIN', 'EBUSY', 'EIO', 'ESTALE', 'ETIMEDOUT'].includes(code);
}

function knownAttempt(value) {
  const match = typeof value === 'string' && /^([a-z-]+) \(([A-Z_]+)\)(?: Codex SQLite history\.lock (?:contention|storage|maintenance) queueMs=\d{1,16} elapsedMs=\d{1,16}\.)?$/.exec(value);
  return match && retryable(match[1], match[2]);
}

const capacityReason = 'Waiting for fresh disk and memory headroom before launch';

export function recordPreparation(item, preparation, capacity = false) {
  const failure = startupEvidence(preparation);
  const history = item.launchHistory ?? [];
  if (!Array.isArray(history) || history.length > 5 || ![...history].every(knownAttempt)) return { retry: false, history: [] };
  const { stage, code, syscall } = failure ?? {};
  const retry = failure?.retryable && failure.cleanup === 'verified' && retryable(stage, code) && (code !== 'EINVAL' || syscall === 'readlink');
  if (capacity && retry && code === 'EAGAIN') {
    // No command was dispatched. A hold or a competing allocation must
    // neither consume nor reset an existing preparation failure budget.
    item.launchHistory = history;
    return { retry: true, history, reason: capacityReason };
  }
  const detail = historyDiagnosis(failure);
  item.launchHistory = [...history, stage ? stage + ' (' + code + ')' + (detail ? ' ' + detail : '') : 'unknown'];
  return { retry: retry === true && history.length < 5, history: item.launchHistory };
}

// The queue and manager share this projection of a pending startup retry.
// Never expose arbitrary waiting text, paths or error messages from persisted state.
export function launchRetryReason({ launchHistory, nextAttemptAt, waitingReason }, now = Date.now()) {
  if (waitingReason === capacityReason && Array.isArray(launchHistory) && launchHistory.length <= 5 && [...launchHistory].every(knownAttempt) && Number.isSafeInteger(nextAttemptAt) && nextAttemptAt > now && Number.isFinite(new Date(nextAttemptAt).getTime())) return capacityReason;
  if (!Array.isArray(launchHistory) || !launchHistory.length || launchHistory.length > 5 || !Number.isSafeInteger(nextAttemptAt) || !(nextAttemptAt > now)) return undefined;
  const deadline = new Date(nextAttemptAt);
  if (![...launchHistory].every(knownAttempt) || !Number.isFinite(deadline.getTime())) return undefined;
  return `${launchHistory.at(-1).replace(/\.$/, '')}. Retry ${launchHistory.length}/5 at ${deadline.toISOString()}`;
}

// Validate even expired retries so a corrupt deadline cannot bypass the
// attempt budget on restart. Preserve the legacy short status if it matches.
export function restoredRetryReason(retry) {
  const reason = launchRetryReason(retry, 0);
  if (!reason) throw new Error('Invalid queue retry record');
  const short = `Retry ${retry.launchHistory.length}/5`;
  return retry.waitingReason === short ? short : reason;
}
