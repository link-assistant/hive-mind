// Only keep fixed categories. A probe command or its stderr can include a private path.
const samples = new Map();
// Keep unrelated probes independent. Only known labels can reach the
// heartbeat, including when the manager reads an older state snapshot.
const probes = new Map([['/proc/meminfo', 'meminfo'], ['/proc/stat', 'cpu-ticks'], ['/proc/loadavg', 'load'], ['/proc/pressure/cpu', 'cpu-pressure'], ['/proc/self/mountinfo', 'mounts'], ['/etc/hostname', 'identity'], ['sysctl -n hw.memsize', 'ram'], ['sysctl -n vm.loadavg', 'load'], ['vm_stat', 'pages'], ...['memory.max', 'memory.current', 'memory.stat', 'cpu.max', 'cpuset.cpus.effective', 'cpu.stat', 'cpu.pressure'].map(name => ['/sys/fs/cgroup/' + name, name])]);
const labels = new Set([...probes.values(), 'inspect', 'info', 'system', 'root', 'data']);
export const knownResourceProbe = name => labels.has(name);
function label(source) {
  if (source.startsWith('df ')) return source === 'df -Pk /' ? 'root' : 'data';
  if (source.startsWith('docker ')) return /^docker (inspect|info|system)\b/.exec(source)?.[1];
  return probes.get(source);
}
export function recordResource(scope, source, error, verbose, now = Date.now()) {
  if (!['host', 'docker'].includes(scope) || typeof source !== 'string') return;
  const probe = label(source);
  const kind = source.startsWith('df ') ? 'filesystem' : ['snapshot-cpu', 'snapshot-memory', 'snapshot-disk'].includes(source) ? source : source.startsWith('docker ') ? 'daemon' : source.startsWith('/proc/') ? 'proc' : 'capacity';
  const key = scope + '/' + kind + (probe ? '/' + probe : '');
  const previous = samples.get(key);
  const code = error ? (['ENOENT', 'EACCES', 'EPERM', 'ETIMEDOUT', 'ENOSPC', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'EAI_AGAIN', 'EIO', 'ELOOP', 'ENOTDIR', 'ENOTFOUND', 'ENETUNREACH'].includes(error.code) ? error.code : error.message === 'Expired host snapshot' ? 'expired' : 'unavailable') : null;
  const changed = previous?.code !== code;
  const report = changed || now - previous.reported >= 300000;
  const action = resourceAction(kind, code);
  const sample = { ...(kind.startsWith('snapshot-') && { source: process.env.HIVE_MIND_METRICS_CLIENT ? 'manager' : 'file' }), scope, kind, probe, code, action, at: now, reported: report ? now : previous.reported, failures: (previous?.failures || 0) + Number(!!code), incidents: (previous?.incidents || 0) + Number(!!code && changed), lastSuccess: code ? previous?.lastSuccess : now };
  samples.set(key, sample);
  if ((verbose || kind.startsWith('snapshot-')) && report && (code || previous?.code)) console.error('[resources]', key, code || 'recovered', sample.source || '', action || '', sample.incidents, 'lastSuccessAgeMs', sample.lastSuccess == null ? 'unknown' : now - sample.lastSuccess);
}
export function resourceHealth() {
  return [...samples.values()];
}

export function resourceAction(kind, code) {
  return !code ? undefined : kind.startsWith('snapshot-') ? 'Check host-metrics.json writer, read permissions and bind mount. Samples expire after 60s.' : kind === 'filesystem' ? 'Check visibility of daemon data root from CLI container. Overlay free space may differ.' : 'Check probe access and container scope.';
}
