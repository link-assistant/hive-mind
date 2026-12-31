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
      const start = resumed?.at || Date.parse((i.recoveryLifecycle?.manager && i.recoveryLifecycle.startedAt) || i.killRecoveryStartedAt);
      if (Number.isFinite(start) && !i.completionNotifiedAt && !i.recoveryLifecycle?.outerTerminal && !(i.observedContainerId && Date.parse(i.worker?.activity) >= start && Date.parse(i.worker?.activity) <= now)) waiting ||= i.executionUuid;
      continue;
    }
    const previous = prior.find(row => row.execution === i.executionUuid && row.containerId === i.observedContainerId);
    const footprint = Math.max(0, i.containerFilesystemLastBytes ?? i.containerFilesystemStartBytes ?? 0);
    const demand = plan.reports.map(row => {
      const ram = row.kind === 'memory';
      const reserve = ram ? config.memory * 1.5 : config.warn;
      const cost = Math.max(ram ? config.ramStartup : config.startup, ram ? i.containerResourceLimits?.lastPeakBytes || 0 : footprint, previous?.peak?.[row.id] || 0) + (previous?.growth?.[row.id] || 0) * config.horizon;
      return cost / Math.max(1, row.free - reserve - Math.max(row.peak, row.rate * config.horizon));
    });
    const ratio = Math.max(0, ...demand);
    const age = Math.max(0, now - wait.notBefore);
    candidates.push({ execution: i.executionUuid, attempt: wait.attempt, footprint, ratio, priority: ratio / (1 + age / 3600000), eligible: wait.notBefore <= now && ratio < 1 });
  }
  candidates.sort((a, b) => a.priority - b.priority || a.footprint - b.footprint || a.execution.localeCompare(b.execution));
  const next = !waiting && plan.ready && !plan.pause.length && !plan.resume && candidates.find(row => row.eligible);
  return { waiting, candidates, next: next?.execution };
}
