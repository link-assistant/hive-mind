// A child can have exited while its stream pumps are still waiting. Bound
// observation separately. Never retry a mutation merely because it timed out.
const operations = new Set(['Telegram poll', 'Telegram authorized history', 'Telegram channel updates', 'Telegram account updates', 'stage Telegram upload', 'getChatAdministrators', 'getChatMemberCount', 'getChatMember', 'GitHub quota', 'verify Telegram notice', 'deliver notice', 'verify effect', 'apply effect', 'verify receipt', 'docker container', 'docker run', 'disk limit snapshot', 'probe', 'monitor', 'stop scan', 'stop visit', 'stop inventory', 'stop status', 'session status', 'layer size', 'consumer', 'admission', 'GitHub read', 'gh pr', 'gh issue', 'gh api', 'df -Pk', 'which $', '--status', '--list', '--stop', '--terminate', '--resume-all', 'screen -ls', 'tmux has-session', 'docker image', 'docker info', 'docker inspect', 'docker exec', 'docker cp', 'docker ps', 'docker kill']);
export const knownProbeOperation = name => operations.has(name);
const active = new Map();
const last = new Map();
const failures = [];
export const staleProbeMs = 120000;

export function observeWork(operation, session) {
  if (!knownProbeOperation(operation)) operation = 'probe';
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
    // A synchronous adapter can abort and then throw before race attaches
    // its handlers. Capture that throw without deferring the actual call.
    const work = new Promise(resolve => resolve(run()));
    const result = await Promise.race([work, cancelled]);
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
