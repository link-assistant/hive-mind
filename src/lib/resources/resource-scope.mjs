import { dirname } from 'node:path';
import { recordResource } from './health.mjs';
import { readBoundedFile } from '../../hive-manager/lib/files.mjs';
import { cpuProbe, cpuUsage, filesystem, hostDisk, inContainer, memoryProbe, probes, snapshotPath, storage } from './resource-probes.mjs';

export function snapshotMetric(snapshot, key, now = Date.now()) {
  const age = now - snapshot.timestamp;
  if (!Number.isSafeInteger(snapshot.timestamp) || !(age >= 0 && age < 60000)) throw new Error('Expired host snapshot');
  const data = snapshot[key];
  if (key === 'cpu') {
    const { cpuCount, usageRatio, loadAvg5, psi } = data;
    return { ...cpuUsage(usageRatio, cpuCount), ...(Number.isFinite(data.psi60) ? { psi60: data.psi60 } : {}), loadAvg5: Number.isFinite(loadAvg5) ? loadAvg5 : null, psi: Number.isFinite(psi) ? psi : null };
  }
  if (![data.totalBytes, data.usedBytes, data.availableBytes].every(Number.isSafeInteger) || data.usedBytes + data.availableBytes > data.totalBytes) throw new Error('Invalid host storage counters');
  if (key === 'memory' && data.usedBytes + data.availableBytes !== data.totalBytes) throw new Error('Invalid host memory counters');
  return storage(data.totalBytes, data.usedBytes, data.availableBytes);
}

export async function readHostSnapshot(key, verbose) {
  try {
    const snapshot = process.env.HIVE_MIND_METRICS_CLIENT ? await (await import('../../host-metrics/network.mjs')).remoteSample() : JSON.parse((await readBoundedFile(snapshotPath, 16384, 'host metrics', { noFollow: true })).toString('utf8'));
    if (verbose) {
      const counters = Object.fromEntries(Object.entries(snapshot[key] || {}).filter(([name, value]) => ['totalBytes', 'usedBytes', 'availableBytes', 'cpuCount', 'usageRatio', 'loadAvg5', 'psi', 'psi60'].includes(name) && Number.isFinite(value)));
      console.error('[resources] host', process.env.HIVE_MIND_METRICS_CLIENT ? 'manager' : 'file', key, Number(snapshot.timestamp), counters);
    }
    const metric = snapshotMetric(snapshot, key);
    recordResource('host', 'snapshot-' + key, null, verbose);
    return { ...metric, expiresAt: Number(snapshot.timestamp) + (process.env.HIVE_MIND_METRICS_CLIENT ? 15000 : 60000) };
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

// A daemon path is not a path in a socket client. Only trust a bind on
// this container. Do not inspect or log source paths or unrelated mounts.
async function stateBind(io, directory, env) {
  if ((env.DOCKER_HOST && !env.DOCKER_HOST.startsWith('unix:///')) || (env.DOCKER_CONTEXT && env.DOCKER_CONTEXT !== 'default')) return null;
  const id = await io.read('/etc/hostname');
  if (!/^[a-f0-9]{12,64}$/.test(id)) return null;
  const format = '{{.Id}}{{range .Mounts}}{{println}}{{.Type}} {{.Destination}}{{end}}';
  const [actual, ...mounts] = (await io.command('docker', 'inspect', '--type', 'container', '--format', format, id)).split('\n');
  if (!/^[a-f0-9]{64}$/.test(actual) || !actual.startsWith(id)) return null;
  if (!mounts.includes('bind ' + directory)) return null;
  const mountInfo = await io.read('/proc/self/mountinfo');
  const mounted = mountInfo.split('\n').some(line => line.split(' ')[4]?.replaceAll('\\040', ' ') === directory && !line.includes(' - overlay '));
  if (!mounted) return null;
  return filesystem(io, directory);
}

export async function selectDisk(full, io, mode, { container = inContainer, directory = dirname(snapshotPath), env = process.env } = {}) {
  let hostStore = full;
  let dockerStore = null;
  if (container) {
    // Measure the actual writable layer even when DockerRootDir is absent,
    // remote, or the Desktop disk image has a smaller limit than its host.
    dockerStore = await filesystem(io, '/').catch(() => null);
    hostStore ??= await stateBind(io, directory, env).catch(() => null);
  }
  if (!container && mode === 'isolated' && (!env.DOCKER_HOST || env.DOCKER_HOST.startsWith('unix:///')) && (!env.DOCKER_CONTEXT || env.DOCKER_CONTEXT === 'default')) {
    try {
      const root = await io.command('docker', 'info', '--format', '{{.DockerRootDir}}');
      if (root.startsWith('/')) dockerStore = await filesystem(io, root);
    } catch {
      /* A Desktop daemon can live outside the host namespace. */
    }
  }
  const stores = [];
  if (hostStore) stores.push({ ...hostStore, scope: 'host', freeScope: full ? 'host' : 'host bind', mode: 'full' });
  if (dockerStore) stores.push({ ...dockerStore, scope: 'docker', freeScope: container ? 'Docker writable layer' : 'Docker data root', mode: 'isolated' });
  const primary = mode === 'isolated' ? stores.find(store => store.scope === 'docker') : stores[0];
  if (!primary) return { scope: 'unavailable', warning: 'Disk reading unavailable. Check the host snapshot and Docker data mount.', stores };
  const result = { ...primary, stores, expiresAt: full?.expiresAt };
  if (!hostStore) result.warning = 'Host disk unavailable. Showing the Docker writable layer.';
  if (container && !dockerStore) result.warning = 'Docker writable layer unavailable';
  if (primary.scope === 'docker') {
    // The daemon summary may refer to a different disk. It is diagnostic
    // only and must never be added to available bytes to invent a capacity.
    try {
      result.components = dockerComponents(await io.command('docker', 'system', 'df', '--format', '{{.Type}}|{{.Size}}'));
    } catch {
      /* Filesystem counters are independent of daemon diagnostics. */
    }
  }
  return result;
}

export async function selectedDisk(verbose) {
  const full = await host('disk', verbose).catch(() => null);
  return selectDisk(full, probes('docker', verbose), process.env.HIVE_MIND_DISK_USAGE_MODE);
}
