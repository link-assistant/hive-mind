import { QUEUE_CONFIG } from '../../queue/config.mjs';
import { recoveryAdmission } from '../../docker/task-memory.mjs';

// Two different observations are required. A restart, or a slow probe, must
// not turn one old sample into continuous evidence of free memory.
const MIN_STABLE_MS = 15000;
const MAX_GAP_MS = 90000;

async function freshMemory() {
  const { getMemoryInfo } = await import('../../limits/index.mjs');
  return getMemoryInfo();
}

export async function reserveRecovery(session, attempt, delayMs, { queue, now = Date.now, read = freshMemory, signal }, verbose) {
  const at = now();
  const state = session.recoveryWait?.attempt === attempt ? session.recoveryWait : { attempt, notBefore: at + delayMs };
  session.recoveryWait = state;
  const wait = reason => ({ reason, pending: true });
  const reset = reason => {
    delete state.safeAt;
    return wait(reason);
  };
  let sample;
  try {
    sample = await read();
  } catch (error) {
    if (verbose) console.log('[recovery] RAM check failed', error.name);
    return reset('Waiting for a verified RAM reading.');
  }
  const memory = sample?.memory;
  if (!sample?.success || !(memory?.usedRatio >= 0 && memory.usedRatio < QUEUE_CONFIG.thresholds.ram.value) || memory.expiresAt <= at) {
    return reset('Waiting for verified RAM below the queue threshold.');
  }
  const limits = session.containerResourceLimits;
  if (limits?.requested?.memoryPolicy?.attempt) {
    const admission = recoveryAdmission(limits, { hostBytes: memory.totalBytes, availableBytes: memory.availableBytes, peakBytes: limits.lastPeakBytes });
    session.recoveryMemory = admission;
    if (!admission.ok) return admission.exhausted ? { reason: admission.reason } : reset(admission.reason);
  }
  const stamp = memory.expiresAt ?? at;
  if (!Number.isFinite(state.safeAt) || at < state.safeAt || at - state.safeAt > MAX_GAP_MS) {
    state.safeAt = at;
    state.sample = stamp;
  }
  if (at < state.notBefore || at - state.safeAt < MIN_STABLE_MS || stamp <= state.sample) return wait('Waiting for stable free memory before recovery.');
  if (session.stopPending || session.stopRequestedByUser || signal?.aborted) return wait('Recovery paused before launch.');
  const { tool, args, url, locale } = session;
  let slot;
  try {
    slot = await queue.reserveStartSlot({ tool, args, url, locale, recovery: true, execution: session.executionUuid });
  } catch (error) {
    if (verbose) console.log('[recovery] Queue admission failed', error.name);
    return wait('Waiting for verified queue availability.');
  }
  if (!slot.startReserved) {
    if (verbose) console.log('[recovery] Admission deferred for attempt ' + attempt);
    return wait(slot.reason || slot.rejectReason || 'Waiting for a queue slot.');
  }
  return slot;
}
