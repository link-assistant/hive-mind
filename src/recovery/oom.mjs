// The last cgroup sample can predate the kill. The launcher can identify
// the main victim even when that sample still shows oom_kill=0.
export function hasMainOom(status) {
  return !infrastructureCause(status) && status?.exitCode === 137 && (status.exitEvidence?.mainOom === true || status.options?.exitEvidence?.mainOom === true || status.exitReason === 'memory-exhaustion (cgroup-oom-killer)');
}

export const hasKills = sample => Number.isSafeInteger(sample?.oomKills) && sample.oomKills > 0;

// A counter reset, fractional value or changed cgroup cannot measure an attempt.
export function killDelta(before, after) {
  if (!Number.isSafeInteger(before?.oomKills) || before.oomKills < 0 || !Number.isSafeInteger(after?.oomKills) || after.oomKills < before.oomKills || before.path !== after.path || before.version !== after.version) return null;
  return after.oomKills - before.oomKills;
}

export const hasCgroupOom = status => hasMainOom(status) || status?.oomKilled === true || hasKills(status?.cgroupMemory);

export function infrastructureCause(status) {
  if (![137, 143, 255].includes(Number(status?.exitCode))) return null;
  if (['host-reboot', 'host-reset'].includes(status.hostInterruption?.cause)) return status.hostInterruption.cause;
  if (status.exitEvidence?.daemonRestart || status.options?.exitEvidence?.daemonRestart || status.exitReason === 'killed (docker daemon restart)') return 'daemon-restart';
  return null;
}
