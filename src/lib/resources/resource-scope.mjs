import { recordResource } from './health.mjs';
import { readBoundedFile } from '../../hive-manager/lib/files.mjs';
import { cpuProbe, cpuUsage, filesystem, hostDisk, inContainer, memoryProbe, probes, snapshotPath, storage } from './resource-probes.mjs';

export function snapshotMetric(snapshot, key, now = Date.now()) {
  const age = now - snapshot.timestamp;
  if (!(age >= 0 && age < 60000)) throw new Error('Expired host snapshot');
  const data = snapshot[key];
  if (key === 'cpu') {
    const { cpuCount, usageRatio, loadAvg5, psi } = data;
    return { ...cpuUsage(usageRatio, cpuCount), loadAvg5: Number.isFinite(loadAvg5) ? loadAvg5 : null, psi: Number.isFinite(psi) ? psi : null };
  }
  if (key === 'memory' && data.usedBytes + data.availableBytes !== data.totalBytes) throw new Error('Invalid host memory counters');
  return storage(data.totalBytes, data.usedBytes, data.availableBytes);
}

export async function readHostSnapshot(key, verbose) {
  try {
    const snapshot = JSON.parse((await readBoundedFile(snapshotPath, 16384, 'host metrics', { noFollow: true })).toString('utf8'));
    if (verbose) {
      const counters = Object.fromEntries(Object.entries(snapshot[key] || {}).filter(([name, value]) => ['totalBytes', 'usedBytes', 'availableBytes', 'cpuCount', 'usageRatio', 'loadAvg5', 'psi'].includes(name) && Number.isFinite(value)));
      console.error('[resources] host', snapshotPath, key, Number(snapshot.timestamp), counters);
    }
    const metric = snapshotMetric(snapshot, key);
    recordResource('host', 'snapshot-' + key, null, verbose);
    return { ...metric, expiresAt: Number(snapshot.timestamp) + 60000 };
  } catch (error) {
    recordResource('host', 'snapshot-' + key, error, verbose);
    throw error;
  }
}

async function host(key, verbose) {
  const io = probes('host', verbose);
  if (!inContainer) return { cpu: cpuProbe, memory: memoryProbe, disk: hostDisk }[key](io);
  return readHostSnapshot(key, verbose);
}

export async function selectedMetric(key, verbose) {
  const scope = process.env.HIVE_MIND_RESOURCE_SCOPE || 'auto';
  if (scope === 'docker' && !inContainer) throw new Error('Docker scope requires a container');
  const docker = () => (key === 'cpu' ? cpuProbe : memoryProbe)(probes('docker', verbose), true);
  if (scope !== 'docker') {
    try {
      const result = { ...(await host(key, verbose)), scope: 'host' };
      if (inContainer && key === 'memory') {
        const local = await docker().catch(() => null);
        if (local?.totalBytes !== result.totalBytes) result.warning = local ? 'Docker ' + local.source + ' total ' + (local.totalBytes / 2 ** 30).toFixed(1) + ' GiB' : 'Docker RAM unavailable';
      }
      return result;
    } catch {
      if (scope !== 'auto' || !inContainer) throw new Error('Host probe unavailable');
    }
  }
  const result = { ...(await docker()), scope: 'docker' };
  if (scope === 'auto') result.warning = 'Host probe unavailable';
  else if (key === 'memory') {
    const remote = await host(key, verbose).catch(() => null);
    if (remote && remote.totalBytes !== result.totalBytes) result.warning = 'Host total ' + (remote.totalBytes / 2 ** 30).toFixed(1) + ' GiB';
  }
  return result;
}

// Use the daemon summary, never per-image virtual sizes (which repeat shared layers).
export function dockerComponents(raw) {
  const names = { Images: 'images', Containers: 'containers', 'Local Volumes': 'volumes', 'Build Cache': 'cache' };
  const parts = {};
  for (const row of raw.split('\n')) {
    const [type, size] = row.split('|');
    const match = size?.match(/^([\d.]+)\s*([kKMGT]?)B$/);
    if (!match || !Object.hasOwn(names, type)) throw new Error('Unknown Docker summary');
    parts[names[type]] = Number(match[1]) * 1000 ** ['', 'K', 'M', 'G', 'T'].indexOf(match[2].toUpperCase());
  }
  if (Object.keys(parts).length !== 4) throw new Error('Incomplete Docker summary');
  return parts;
}

export async function selectDisk(full, io, mode) {
  if (mode !== 'isolated' && full) return { ...full, scope: 'host', mode: 'full' };
  const warnings = [];
  if (!full) warnings.push('Host disk unavailable');
  let free = full;
  let freeScope = 'host';
  if (!free) {
    try {
      const root = await io.command('docker', 'info', '--format', '{{.DockerRootDir}}');
      if (!root.startsWith('/')) throw new Error('No Docker data root');
      free = await filesystem(io, root);
      freeScope = 'Docker data root';
    } catch {
      warnings.push('Docker data root unavailable');
    }
  }
  try {
    if (!free) throw new Error('Unknown available space');
    const components = dockerComponents(await io.command('docker', 'system', 'df', '--format', '{{.Type}}|{{.Size}}'));
    const used = Object.values(components).reduce((a, b) => a + b, 0);
    return { ...storage(used + free.availableBytes, used, free.availableBytes), components, expiresAt: free.expiresAt, scope: 'docker', mode: 'isolated', freeScope, warning: warnings.join(', ') };
  } catch {
    return { scope: 'unavailable', warning: [...warnings, 'Isolated disk usage unavailable'].join(', '), availableBytes: free?.availableBytes, freeScope };
  }
}

export async function selectedDisk(verbose) {
  const full = await host('disk', verbose).catch(() => null);
  return selectDisk(full, probes('docker', verbose), process.env.HIVE_MIND_DISK_USAGE_MODE);
}
