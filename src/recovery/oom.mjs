// The last cgroup sample can predate the kill. The launcher can identify
// the main victim even when that sample still shows oom_kill=0.
export function hasMainOom(status) {
  return status?.exitCode === 137 && (status.exitEvidence?.mainOom === true || status.options?.exitEvidence?.mainOom === true || status.exitReason === 'memory-exhaustion (cgroup-oom-killer)');
}

export const hasCgroupOom = status => hasMainOom(status) || status?.oomKilled === true || status?.cgroupMemory?.oomKills > 0;
