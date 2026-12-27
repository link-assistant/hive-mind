// Only keep fixed categories. A probe command or its stderr can include a private path.
const samples = new Map();
export function recordResource(scope, source, error, verbose, now = Date.now()) {
  const kind = source.startsWith('df ') ? 'filesystem' : source.startsWith('snapshot-') ? source : source.startsWith('docker ') ? 'daemon' : source.startsWith('/proc/') ? 'proc' : 'capacity';
  const key = scope + '/' + kind;
  const previous = samples.get(key);
  const code = error ? (['ENOENT', 'EACCES', 'EPERM', 'ETIMEDOUT', 'ENOSPC'].includes(error.code) ? error.code : error.message === 'Expired host snapshot' ? 'expired' : 'unavailable') : null;
  const changed = previous?.code !== code;
  const report = changed || now - previous.reported >= 300000;
  const action = resourceAction(kind, code);
  const sample = { scope, kind, code, action, at: now, reported: report ? now : previous.reported, failures: (previous?.failures || 0) + Number(!!code), incidents: (previous?.incidents || 0) + Number(!!code && changed), lastSuccess: code ? previous?.lastSuccess : now };
  samples.set(key, sample);
  if (verbose && report && (code || previous?.code)) console.error('[resources]', key, code || 'recovered', action || '', sample.incidents);
}
export function resourceHealth() {
  return [...samples.values()];
}

export function resourceAction(kind, code) {
  return !code ? undefined : kind.startsWith('snapshot-') ? 'Check host metrics writer and bind mount. Samples expire after 60s.' : kind === 'filesystem' ? 'Check visibility of daemon data root from CLI container. Overlay free space may differ.' : 'Check probe access and container scope.';
}
