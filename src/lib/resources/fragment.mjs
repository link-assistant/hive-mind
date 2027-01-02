// POSIX block counters use the fundamental allocation unit. On a host
// bind this can be 4 KiB even when the preferred I/O size is 1 MiB.
export function fragment({ frsize, bsize }) {
  const value = Number(frsize === undefined ? bsize : frsize);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid filesystem allocation unit');
  return value;
}

export function availableBytes(stats) {
  const available = Number(stats.bavail);
  if (stats.frsize === undefined && Number(stats.bsize) > 65536) throw new Error('Missing fundamental allocation unit');
  const bytes = available * fragment(stats);
  if (!Number.isSafeInteger(available) || available < 0 || !Number.isSafeInteger(bytes) || (stats.blocks !== undefined && !(available <= Number(stats.blocks))) || (stats.bfree !== undefined && !(available <= Number(stats.bfree)))) throw new Error('Invalid filesystem capacity');
  return bytes;
}
