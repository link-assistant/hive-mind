// A child can have exited while its stream pumps are still waiting. Bound
// observation separately. Never retry a mutation merely because it timed out.
const active = new Map();
const last = new Map();
const failures = [];
export const staleProbeMs = 120000;

export function observeWork(operation, session) {
  const token = Symbol();
  const since = Date.now();
  active.set(token, { operation, session, since });
  return (outcome = 'settled') => {
    if (!active.delete(token)) return;
    const at = Date.now();
    const prior = last.get(operation);
    const durationMs = Math.max(0, at - since);
    const lastTimeout = outcome === 'timeout' ? at : prior?.lastTimeout;
    const lastSettled = outcome === 'settled' ? at : prior?.lastSettled;
    last.set(operation, { at, outcome, durationMs, lastSettled, lastTimeout, timeouts: (prior?.timeouts || 0) + Number(outcome === 'timeout') });
    if (outcome === 'timeout' || outcome === 'error') {
      failures.push({ operation, session, outcome, at, durationMs });
      if (failures.length > 32) failures.shift();
    }
  };
}

export function probeHealth(now = Date.now()) {
  const degraded = [...last.values()].some(entry => now - entry.lastTimeout < staleProbeMs) || [...active.values()].some(entry => now - entry.since > staleProbeMs);
  return { sampledAt: now, degraded, pending: [...active.values()].map(({ operation, session, since }) => ({ operation, session, since, ageMs: Math.max(0, now - since) })), last: Object.fromEntries(last), failures: failures.slice() };
}

export async function boundedProbe(operation, run, signal, session) {
  signal.throwIfAborted();
  const finish = observeWork(operation, session);
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const result = await Promise.race([run(), cancelled]);
    signal.throwIfAborted();
    finish();
    return result;
  } catch (error) {
    finish(signal.aborted ? (signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled') : 'error');
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export function probeCommand(dollar, options) {
  const { signal = AbortSignal.timeout(5000) } = options;
  return (strings, ...args) => {
    const operation = strings[0].trim().split(/\s+/).slice(0, 2).join(' ') || strings[1]?.trim().split(' ')[0] || 'probe';
    return boundedProbe(operation, () => dollar({ ...options, signal, stdin: 'ignore', interactive: false })(strings, ...args), signal);
  };
}
