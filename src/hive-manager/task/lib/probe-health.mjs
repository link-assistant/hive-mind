import { dateSample, previousSamples } from '../../../lib/limits/sample-health.mjs';
import { staleProbeMs } from '../../../lib/runtime/probe-deadline.mjs';
import { resourceAction } from '../../../lib/resources/health.mjs';

// A state snapshot can outlive the writer. Recalculate ages for the time of
// inspection, and ignore arbitrary diagnostic text in older snapshots.
const operations = new Set(['monitor', 'stop scan', 'stop visit', 'stop inventory', 'stop status', 'session status', 'layer size', 'consumer', 'admission', 'GitHub read', 'gh pr', 'gh issue', 'gh api', 'df -Pk', 'which $', '--status', '--list', '--stop', '--terminate', '--resume-all', 'screen -ls', 'tmux has-session', 'docker image', 'docker info', 'docker inspect', 'docker exec', 'docker cp', 'docker ps', 'docker kill']);
const timing = (row, keys) => Object.fromEntries(keys.filter(key => Number.isFinite(row[key])).map(key => [key, row[key]]));
function observation(row, now) {
  const fields = timing(row, ['at', 'durationMs', 'lastSettled', 'lastTimeout', 'timeouts', 'since']);
  const since = fields.since ?? fields.at;
  if (Number.isFinite(since)) fields.ageMs = Math.max(0, now - since);
  if (['settled', 'timeout', 'cancelled', 'error'].includes(row.outcome)) fields.outcome = row.outcome;
  if (typeof row.session === 'string' && /^[\w-]{1,80}$/.test(row.session)) fields.session = row.session;
  return fields;
}
function resource(row) {
  const kind = row.kind;
  const code = row.code === null ? null : ['ENOENT', 'EACCES', 'EPERM', 'ETIMEDOUT', 'ENOSPC', 'expired'].includes(row.code) ? row.code : 'unavailable';
  return { scope: row.scope, kind, code, action: resourceAction(kind, code), ...timing(row, ['at', 'reported', 'failures', 'incidents', 'lastSuccess']) };
}
export function readProbeHealth(instance, now = Date.now()) {
  try {
    const data = JSON.parse(instance.health);
    if (!data || typeof data.degraded !== 'boolean') return null;
    const sampledAt = Number.isFinite(data.sampledAt) ? data.sampledAt : Date.parse(instance.heartbeatAt);
    const rows = entries => (entries || []).filter(row => operations.has(row?.operation)).map(row => ({ operation: row.operation, ...observation(row, now) }));
    const pending = rows((data.pending || []).map(row => ({ ...row, since: row.since ?? sampledAt - row.ageMs })));
    const last = Object.fromEntries(
      Object.entries(data.last || {})
        .filter(([op]) => operations.has(op))
        .map(([op, row]) => [op, observation(row, now)])
    );
    const resources = (data.resources || []).filter(row => ['docker', 'host'].includes(row?.scope) && ['snapshot-cpu', 'snapshot-memory', 'snapshot-disk', 'filesystem', 'daemon', 'proc', 'capacity'].includes(row.kind)).map(resource);
    const history = previousSamples(instance.health);
    const latest = previousSamples(JSON.stringify({ providers: data.providers }));
    const providers = Object.fromEntries(Object.entries(latest).map(([key, values]) => [key, dateSample(values.at(-1), now)]));
    const degraded = data.degraded || pending.some(row => row.ageMs > staleProbeMs) || ['consumer', 'stop scan'].some(op => last[op]?.ageMs > staleProbeMs && !pending.some(row => row.operation === op));
    return { sampledAt, degraded, pending, last, failures: rows(data.failures).slice(-32), providers, providerHistory: history, resources };
  } catch {
    return null;
  }
}
