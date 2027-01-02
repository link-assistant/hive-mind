import { fragment } from './fragment.mjs';
import { recordResource } from './health.mjs';
import { execFile } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { access, readFile, statfs } from 'node:fs/promises';
import { cpus, freemem, homedir, totalmem } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const group = '/sys/fs/cgroup/';
const state = process.env.HIVE_MIND_STATE_DIR || join(homedir(), '.hive-mind');
export const snapshotPath = join(state, 'host-metrics.json');
async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
export const inContainer = process.platform === 'linux' && ((await exists('/.dockerenv')) || (await exists('/run/.containerenv')) || !!process.env.container || !!process.env.KUBERNETES_SERVICE_HOST);

// Only trace known numeric probes. Never dump a general Docker response or environment.
export function probes(scope, verbose) {
  async function trace(source, fn) {
    try {
      const raw = await fn();
      recordResource(scope, source, null, verbose);
      return raw.trim();
    } catch (error) {
      recordResource(scope, source, error, verbose);
      throw error;
    }
  }
  return {
    read: path => trace(path, () => readFile(path, 'utf8')),
    command: (...args) => trace(args.join(' '), async () => (await run(args[0], args.slice(1), { timeout: 10000, env: { ...process.env, LC_ALL: 'C' } })).stdout),
  };
}

function positive(value) {
  if (!Number.isFinite(value) || value <= 0) throw new Error('Invalid resource capacity');
  return value;
}

export function storage(totalBytes, usedBytes, availableBytes) {
  positive(totalBytes);
  if (![usedBytes, availableBytes].every(n => Number.isFinite(n) && n >= 0 && n <= totalBytes)) throw new Error('Invalid storage counters');
  const usedRatio = usedBytes / positive(usedBytes + availableBytes);
  return { totalBytes, usedBytes, availableBytes, reservedBytes: Math.max(0, totalBytes - usedBytes - availableBytes), usedRatio, usedPercentage: Math.round(100 * usedRatio), freePercentage: (100 * availableBytes) / totalBytes };
}

export async function filesystem(io, path) {
  if (process.platform === 'win32') {
    const volumeStats = await statfs(path);
    const bsize = fragment(volumeStats);
    const { blocks, bfree, bavail } = volumeStats;
    return storage(blocks * bsize, (blocks - bfree) * bsize, bavail * bsize);
  }
  const row = (await io.command('df', '-Pk', path)).split('\n').at(-1);
  const match = row.match(/\s(\d+)\s+(\d+)\s+(-?\d+)\s+\d+%/);
  if (!match) throw new Error('Invalid df counters');
  return storage(Number(match[1]) * 1024, Number(match[2]) * 1024, Math.max(0, Number(match[3])) * 1024);
}

export async function hostDisk(io, directory = state) {
  return filesystem(io, process.platform === 'darwin' ? '/System/Volumes/Data' : (await exists(directory)) ? directory : homedir());
}

export function macAvailable(raw) {
  const size = positive(Number(raw.match(/page size of (\d+) bytes/)?.[1]));
  const pages = ['free', 'inactive', 'speculative'].map(key => Number(raw.match(new RegExp('Pages ' + key + ':\\s+(\\d+)'))?.[1]));
  if (!pages.every(Number.isFinite)) throw new Error('Missing vm_stat counters');
  return pages.reduce((a, b) => a + b, 0) * size;
}

export async function memoryProbe(io, docker = false, platform = process.platform) {
  let total = totalmem();
  let available = freemem();
  let source = 'host';
  if (platform === 'darwin') {
    total = Number(await io.command('sysctl', '-n', 'hw.memsize'));
    available = macAvailable(await io.command('vm_stat'));
  } else if (platform === 'linux') {
    const raw = await io.read('/proc/meminfo');
    total = Number(raw.match(/^MemTotal:\s+(\d+)/m)?.[1]) * 1024;
    available = Number(raw.match(/^MemAvailable:\s+(\d+)/m)?.[1]) * 1024;
    if (docker) {
      source = 'VM/namespace';
      const max = await io.read(group + 'memory.max');
      if (max !== 'max' && positive(Number(max)) <= total) {
        source = 'cgroup';
        total = Number(max);
        const current = Number(await io.read(group + 'memory.current'));
        const stat = await io.read(group + 'memory.stat');
        const file = Number(stat.match(/^file (\d+)/m)?.[1]);
        const shmem = Number(stat.match(/^shmem (\d+)/m)?.[1] ?? 0);
        if (!Number.isFinite(current) || current < 0) throw new Error('Invalid cgroup memory usage');
        available = Math.max(0, total - Math.max(0, current - Math.max(0, file - shmem)));
      }
    }
  }
  return { ...storage(total, total - available, available), source };
}

export function cpuCapacity(max, set, count) {
  if (!/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(set)) throw new Error('Invalid effective CPU set');
  const [quota, period] = max.split(/\s+/);
  const allowed = set.split(',').reduce((sum, range) => {
    const [first, last = first] = range.split('-').map(Number);
    return sum + positive(last - first + 1);
  }, 0);
  return positive(Math.min(count, allowed, quota === 'max' ? Infinity : Number(quota) / positive(Number(period))));
}

export function linuxTicks(raw) {
  const ticks = raw.split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
  const total = ticks.reduce((a, b) => a + b, 0);
  return { total, busy: total - ticks[3] - ticks[4] };
}

export function cpuTime(before, after, cpuCount) {
  const ratio = (after.busy - before.busy) / positive(after.total - before.total);
  if (!Number.isFinite(ratio) || ratio < 0) throw new Error('Invalid CPU counters');
  return cpuUsage(Math.min(1, ratio), cpuCount);
}

export function cpuUsage(usageRatio, cpuCount) {
  if (!Number.isFinite(usageRatio) || usageRatio < 0 || usageRatio > 1) throw new Error('Invalid CPU usage');
  return { cpuCount: positive(cpuCount), usageRatio, usagePercentage: Math.round(100 * usageRatio), usedCpuCores: usageRatio * cpuCount };
}

export function parseLoad(raw) {
  const [loadAvg1, loadAvg5, loadAvg15] = raw
    .replace(/^.*load averages?:\s*|[{},]/gi, '')
    .trim()
    .split(/\s+/)
    .map(Number);
  return [loadAvg1, loadAvg5, loadAvg15].every(n => Number.isFinite(n) && n >= 0) ? { loadAvg1, loadAvg5, loadAvg15 } : {};
}

export async function cpuProbe(io, docker = false, platform = process.platform) {
  let count = cpus().length;
  if (docker) count = cpuCapacity(await io.read(group + 'cpu.max'), await io.read(group + 'cpuset.cpus.effective'), count);
  async function sample() {
    if (docker) {
      const stat = await io.read(group + 'cpu.stat');
      return { busy: Number(stat.match(/^usage_usec (\d+)/m)?.[1]), total: performance.now() * 1000 * count };
    }
    if (platform === 'linux') return linuxTicks(await io.read('/proc/stat'));
    let busy = 0,
      total = 0;
    for (const { times } of cpus()) {
      busy += times.user + times.nice + times.sys + times.irq;
      total += times.idle;
    }
    return { busy, total: total + busy };
  }
  const before = await sample();
  await delay(500);
  const result = cpuTime(before, await sample(), count);
  const load = await (platform === 'darwin' ? io.command('sysctl', '-n', 'vm.loadavg') : io.read('/proc/loadavg')).catch(() => '');
  const pressure = await io.read(docker ? group + 'cpu.pressure' : '/proc/pressure/cpu').catch(() => '');
  const psi = Number(pressure.match(/some avg10=([\d.]+)/)?.[1]);
  const psi60 = Number(pressure.match(/^some .*?\bavg60=([\d.]+)/m)?.[1]);
  return { ...result, ...parseLoad(load), ...(Number.isFinite(psi60) ? { psi60 } : {}), ...(Number.isFinite(psi) ? { psi } : {}) };
}
