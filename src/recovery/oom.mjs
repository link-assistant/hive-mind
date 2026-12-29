// The last cgroup sample can predate the kill. The launcher can identify
// the main victim even when that sample still shows oom_kill=0.
export function hasMainOom(status) {
  return !infrastructureCause(status) && status?.exitCode === 137 && (status.exitEvidence?.mainOom === true || status.options?.exitEvidence?.mainOom === true || status.exitReason === 'memory-exhaustion (cgroup-oom-killer)');
}

export const hasCgroupOom = status => hasMainOom(status) || status?.oomKilled === true || status?.cgroupMemory?.oomKills > 0;

export function infrastructureCause(status) {
  if (![137, 143, 255].includes(Number(status?.exitCode))) return null;
  if (['host-reboot', 'host-reset'].includes(status.hostInterruption?.cause)) return status.hostInterruption.cause;
  if (status.exitEvidence?.daemonRestart || status.options?.exitEvidence?.daemonRestart || status.exitReason === 'killed (docker daemon restart)') return 'daemon-restart';
  return null;
}
