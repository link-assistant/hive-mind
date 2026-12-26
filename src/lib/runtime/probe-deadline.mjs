// A child can have exited while its stream pumps are still waiting. Bound
// observation separately. Never retry a mutation merely because it timed out.
const active = new Map();
const last = new Map();

export function observeWork(operation, session) {
  const token = Symbol();
  active.set(token, { operation, session, since: Date.now() });
  return (outcome = 'settled') => {
    if (active.delete(token)) last.set(operation, { at: Date.now(), outcome, lastTimeout: outcome === 'timeout' ? Date.now() : last.get(operation)?.lastTimeout });
  };
}

export function probeHealth(now = Date.now()) {
  const degraded = [...last.values()].some(entry => now - entry.lastTimeout < 120000) || [...active.values()].some(entry => now - entry.since > 120000);
  return { degraded, pending: [...active.values()].map(({ operation, session, since }) => ({ operation, session, ageMs: now - since })), last: Object.fromEntries(last) };
}

export async function boundedProbe(operation, run, signal) {
  signal.throwIfAborted();
  const finish = observeWork(operation);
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
