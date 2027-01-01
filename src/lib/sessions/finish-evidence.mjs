import { infrastructureCause } from '../../recovery/oom.mjs';

function iso(value) {
  if (!value) return null;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) && ms > 0 && ms <= 8640000000000000 ? new Date(ms).toISOString() : null;
}

// The Docker engine may reconcile many tasks in the same millisecond.
// Neither that timestamp nor a shared exit code establishes a cause.
export function finishEvidence(attempt = {}) {
  const interruption = infrastructureCause(attempt);
  const recordedAt = iso(attempt.endTime ?? attempt.finishedAt);
  const observation = attempt.endTimeSource === 'observed-at' || interruption || attempt.exitCode === 255;
  const source = !recordedAt ? 'unknown' : attempt.endTimeSource === 'docker-finished-at' ? 'docker' : attempt.endTimeSource === 'observed-at' ? 'monitor' : 'launcher';
  return {
    source,
    recordedAt,
    confidence: !recordedAt ? 'unknown' : observation ? 'observation only' : source === 'docker' ? 'engine timestamp' : 'reported',
    endedAt: observation ? null : recordedAt,
    interruption,
    stopRequested: Boolean(attempt.stopRequestedByUser || attempt.stopRequestedAt || attempt.stopPending || attempt.stopDeliveredAt || attempt.stopConfirmed),
    lastActivity: iso(attempt.worker?.activity ?? attempt.lastActivityAt),
    outageStart: iso(attempt.exitEvidence?.daemonStoppedAt),
    outageEnd: iso(attempt.exitEvidence?.daemonStartedAt ?? attempt.hostInterruption?.bootTime),
  };
}
export function finishDescription(attempt) {
  const info = finishEvidence(attempt);
  const details = [info.interruption, info.stopRequested && 'stop requested', info.lastActivity && 'last activity ' + info.lastActivity, info.outageStart && 'outage began ' + info.outageStart, info.outageEnd && 'restart ' + info.outageEnd].filter(Boolean);
  const label = info.endedAt ? 'Finished ' + info.endedAt : 'Finish time unknown' + (info.recordedAt ? ', recorded ' + info.recordedAt : '');
  return label + ' (' + [info.source, info.confidence, ...details].join(', ') + ')';
}
