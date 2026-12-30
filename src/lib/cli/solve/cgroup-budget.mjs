// The tightest ceiling and the least remaining headroom can belong to
// different groups. Keep usage paired with its own limit for diagnostics.
export function cgroupBudget(snapshot) {
  const ceilings = [snapshot, ...(snapshot?.parents ?? [])].filter(group => Number.isFinite(group?.limitBytes) && group.limitBytes > 0);
  if (!ceilings.length) return { limitBytes: null, currentBytes: null, headroom: null };
  const { limitBytes, currentBytes } = ceilings.reduce((a, b) => (a.limitBytes <= b.limitBytes ? a : b));
  const headroom = ceilings.every(group => Number.isFinite(group.currentBytes)) ? Math.max(0, Math.min(...ceilings.map(group => group.limitBytes - group.currentBytes))) : null;
  return { limitBytes, currentBytes, headroom };
}
