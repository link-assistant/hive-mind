import { latestWorker, workerStatus } from './worker-progress.mjs';
// Choose across the parent and nested command before deriving any view.
// A newer pending delivery is real worker evidence, even during a 429.
export function currentProgress(info = {}) {
  const states = [info.solveProgress, info.fixProgress].filter(Boolean);
  const events = states.flatMap(state => [state.pending, state.event]).filter(Boolean);
  const event = events.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))[0];
  const phase = info.completionStatus || (info.paused || info.pausedAt ? 'paused' : info.recoveryLifecycle ? 'recovering' : event?.phase || states[0]?.phase);
  const sample = latestWorker('', info, Date.now());
  if (sample?.wait && !info.completionStatus && !info.paused && !info.pausedAt && (!event?.at || sample.at >= event.at)) {
    const reason = workerStatus(sample, Date.now());
    return { phase: sample.wait === 'ci' ? 'waiting-for-ci' : 'sleeping', waiting: true, at: sample.at, reason, header: sample.wake ? reason + ' · wake ' + sample.wake : reason, since: sample.activity, deadline: sample.wake, nextCheck: sample.wake };
  }
  const waiting = ['waiting-limits', 'verifying', 'sleeping', 'dependabot-wait', 'waiting-for-ci'].includes(phase);
  return {
    phase,
    waiting,
    at: event?.at,
    reason: event?.reason,
    provider: event?.provider,
    lastSuccessfulProbe: event?.lastSuccessfulProbe,
    timezone: event?.timezone,
    outstanding: event?.outstanding,
    remaining: event?.remaining,
    merged: event?.merged,
    total: event?.total,
    deadline: event?.deadline,
    header: states.find(state => event && state.pending === event && event.phase === phase)?.pendingHeader || states.find(state => state.event === event && state.phase === phase)?.header,
    deliveredAt: states
      .map(state => state.deliveredAt)
      .concat(info.livePullRequest?.deliveredAt)
      .filter(Boolean)
      .sort()
      .at(-1),
    ...(waiting && { since: event?.since, resetAt: event?.resetAt, nextCheck: event?.nextCheck, provider: event?.provider }),
  };
}
