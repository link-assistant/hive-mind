// Only accept the bounded, public fields emitted by the worker. A transcript
// can also contain quoted logs, commands, arguments and provider responses.
export const WORKER_MARKER = '[HIVE-MIND WORKER] ';

// The launcher may reuse the execution and Docker ID across attempts.
// Progress must follow every relevant start, including the last unpause.
export function verifiedRecoveryActivity(info, now, unpausedAt) {
  const activity = Date.parse(info.worker?.activity);
  const lifecycle = info.recoveryLifecycle;
  const starts = [info.killRecoveryStartedAt, info.capacityUnpausedAt, lifecycle?.kind === 'container' ? lifecycle.startedAt : undefined].filter(value => value != null).map(value => Date.parse(value));
  if (unpausedAt != null) starts.push(unpausedAt);
  return Boolean(info.observedContainerId && starts.length && activity <= now && activity >= Math.max(...starts));
}
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
export const isHead = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const id = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
export function workerEvidence(data) {
  if (!id(data?.id) || !timestamp(data.at)) return null;
  const result = { id: data.id, at: data.at };
  if (timestamp(data.activity) && data.activity <= data.at) result.activity = data.activity;
  for (const key of ['local', 'pushed']) {
    if (!isHead(data[key])) continue;
    result[key] = data[key];
    const count = data[key + 'Count'];
    if (Number.isSafeInteger(count) && count >= 0) result[key + 'Count'] = count;
  }
  if (result.local && result.pushed && Number.isSafeInteger(data.ahead) && data.ahead >= 0) result.ahead = data.ahead;
  if (result.local && data.pinned === true) result.pinned = true;
  if (result.pushed && ['running', 'success', 'failure', 'cancelled', 'skipped', 'completed', 'none'].includes(data.ci)) result.ci = data.ci;
  if (result.pushed && Number.isSafeInteger(data.run) && data.run > 0) result.run = data.run;
  if (['ci', 'sleep'].includes(data.wait) && (data.wake == null || timestamp(data.wake))) {
    result.wait = data.wait;
    if (data.wake) result.wake = data.wake;
  }
  if (timestamp(data.checked) && data.checked <= data.at) result.checked = data.checked;
  return result;
}

export function latestWorker(text, info, now) {
  const start = new Date(info.startedAt ?? info.startTime).getTime() || 0;
  let latest = workerEvidence(info.worker);
  if (latest && (Date.parse(latest.at) < start || Date.parse(latest.at) > now)) latest = null;
  for (const line of text.split('\n')) {
    if (line.length > 2048 || !line.includes(WORKER_MARKER)) continue;
    const match = /^(?:\d{4}-\d\d-\d\dT[\d:.]+Z )?(?:\[[^\]]*\] )*\[HIVE-MIND WORKER\] (\{.*\})\r?$/.exec(line);
    if (!match) continue;
    try {
      const entry = workerEvidence(JSON.parse(match[1]));
      if (!entry || Date.parse(entry.at) > now || Date.parse(entry.at) < start || latest?.at > entry.at) continue;
      latest = entry;
    } catch {
      /* incomplete write */
    }
  }
  return latest;
}

export function workerStatus(worker, now) {
  if (worker.wait) {
    if (!worker.wake) return 'Sleep observed · deadline unknown' + (worker.wait === 'ci' ? ' · CI ' + (worker.ci ?? 'unknown') : '');
    if (now >= Date.parse(worker.wake)) return 'Wake overdue';
    if (worker.wait === 'sleep') return 'Planned sleep';
    if (['success', 'failure', 'cancelled', 'skipped', 'completed'].includes(worker.ci)) return 'CI finished before wake';
    return 'Waiting for CI';
  }
  if (now - Date.parse(worker.activity || worker.at) >= 600000) return 'No recent work observed · possibly stalled';
  return 'Monitoring';
}

export function formatWorker(worker, now, active = true) {
  const count = (n, label) => (n ?? 'unknown') + ' ' + label;
  const lines = ['Attempt ID ' + worker.id, 'Git since attempt start · ' + count(worker.localCount, 'local') + ' ' + (worker.local?.slice(0, 12) ?? 'unknown') + ' · ' + count(worker.pushedCount, 'pushed') + ' ' + (worker.pushed?.slice(0, 12) ?? 'unknown') + ' · ' + count(worker.ahead, 'unpushed') + (worker.pinned ? ' (retained ref)' : ''), (worker.run ? 'CI run ' + worker.run : 'CI on pushed head') + ' · ' + (worker.ci ?? 'unknown') + ' · sampled ' + (worker.checked || worker.at)];
  if (worker.activity) lines.push('Last worker activity ' + worker.activity);
  if (active) lines.push(workerStatus(worker, now) + (worker.wake ? ' · ' + (worker.wait === 'ci' ? 'CI wait' : 'sleep') + ' · wake ' + worker.wake : ''));
  return lines.join('\n');
}
