import { verifiedRecoveryActivity } from '../lib/sessions/worker-progress.mjs';

// A retained layer is already reflected in free space. Charge only the
// next burst and new writes. Use half a startup budget for missing growth.
export function recoveryCost(reports, config, task, now) {
  let ratio = 0;
  const unknown = [];
  for (const row of reports) {
    if (task.scopes && !task.scopes.includes(row.id)) continue;
    if (row.writers && !row.writers.includes(task.execution)) continue;
    const ram = row.kind === 'memory';
    const reserve = ram ? config.memory * 2 : config.resume;
    const startup = ram ? config.ramStartup : config.startup;
    const rate = task.growth?.[row.id];
    const stamp = task.measured?.[row.id] ?? task.at;
    const known = Number.isFinite(rate) && rate >= 0 && (stamp == null || (now >= stamp && now - stamp <= 600000));
    if (!known) unknown.push(row.id);
    const burst = Math.max(startup, ram ? task.ramPeak || 0 : 0, task.peak?.[row.id] || 0);
    const growth = known ? rate * config.horizon : Math.max(1, startup / 2);
    const available = row.free - reserve - Math.max(row.peak, row.rate * config.horizon);
    ratio = Math.max(ratio, (burst + growth) / Math.max(1, available));
  }
  const age = Math.max(0, now - (task.since ?? now));
  return { ratio, unknown, priority: ratio / (1 + age / 3600000) };
}

export const compareDemand = (a, b) => a.unknown.length - b.unknown.length || a.priority - b.priority || a.footprint - b.footprint || a.execution.localeCompare(b.execution);

// Only candidates already admitted by the recovery policy and backed by a
// persisted attempt may enter this ranking. An exit code is never a ticket.
export function recoveryOrder(sessions, plan, config, now, prior = [], journal = []) {
  const candidates = [];
  let waiting;
  for (const { sessionInfo: i } of sessions) {
    if (!i.executionUuid || i.isolationBackend !== 'docker' || i.stopRequestedByUser || i.stopPending || i.stopDeliveredAt || i.paused || i.retainedForResume || i.killRecoverySessionId) continue;
    const wait = i.recoveryWait;
    if (!wait) {
      const resumed = journal.findLast(row => row.action === 'unpause' && row.outcome === 'confirmed' && row.execution === i.executionUuid && row.containerId === i.observedContainerId);
      if ((resumed || i.capacityUnpausedAt || i.recoveryLifecycle?.manager || i.killRecoveryStartedAt) && !i.completionNotifiedAt && !i.recoveryLifecycle?.outerTerminal && !verifiedRecoveryActivity(i, now, resumed?.at)) waiting ||= i.executionUuid;
      continue;
    }
    const previous = prior.find(row => row.execution === i.executionUuid && row.containerId === i.observedContainerId);
    const footprint = Math.max(0, i.containerFilesystemLastBytes ?? i.containerFilesystemStartBytes ?? 0);
    const cost = recoveryCost(plan.reports, config, { ...previous, execution: i.executionUuid, since: wait.notBefore, ramPeak: i.containerResourceLimits?.lastPeakBytes }, now);
    candidates.push({ execution: i.executionUuid, attempt: wait.attempt, footprint, ...cost, eligible: wait.notBefore <= now && cost.ratio < 1 });
  }
  candidates.sort(compareDemand);
  const best = candidates.find(row => row.eligible);
  const next = !waiting && plan.ready && !plan.pause.length && best && (!plan.resume || (plan.thaw && compareDemand(best, plan.thaw) < 0)) && best;
  return { waiting, candidates, next: next?.execution };
}
