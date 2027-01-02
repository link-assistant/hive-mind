import { fragment } from '../../resources/fragment.mjs';
import { hasKills } from '../../../recovery/oom.mjs';
import { topProcesses, describeProcesses } from './process-memory.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import v8 from 'node:v8';

import { measureAgentSnapshotUsage } from '../../agents/snapshot-store.mjs';

// Container identity is stable for this process. Collect it asynchronously
// once so error reporting never opens files in a bot handler.
const containerMarkers = new Set();
const initCgroup = await Promise.all([
  fs.readFile('/proc/1/cgroup', 'utf8').catch(() => ''),
  ...['/.dockerenv', '/run/.containerenv'].map(file =>
    fs.access(file).then(
      () => containerMarkers.add(file),
      () => {}
    )
  ),
]).then(([text]) => text);

export const RESOURCE_MARKER_PREFIX = '📈 [RESOURCES]';

export const RESOURCE_PHASE_SOLVE_START = 'solve_start';
export const RESOURCE_PHASE_AFTER_CLONE = 'after_clone';
export const RESOURCE_PHASE_AFTER_AGENT = 'after_agent';
export const RESOURCE_PHASE_SOLVE_EXIT = 'solve_exit';
export const RESOURCE_PHASE_RESTART_BEFORE = 'restart_before';
export const RESOURCE_PHASE_RESTART_AFTER = 'restart_after';
export const RESOURCE_PHASE_BOT_HEARTBEAT = 'bot_heartbeat';
// Issue #2189: the run that died of a V8 heap OOM inside the log sanitizer had
// its last resource sample at `after_agent` (RSS 373 MB), ten minutes before the
// fatal error — the whole log-upload phase was untelemetered, so the post-mortem
// could not tell a heap blow-up from an external kill. These phases bracket it.
export const RESOURCE_PHASE_LOG_UPLOAD_START = 'log_upload_start';
export const RESOURCE_PHASE_LOG_UPLOAD_END = 'log_upload_end';

// A V8 heap this close to its own limit is the shape of an imminent
// "FATAL ERROR: Reached heap limit" abort; surface it while the process is
// still alive to print it.
export const HEAP_PRESSURE_WARN_PERCENT = 85;

const RESOURCE_PHASES_BY_PREFERENCE = [RESOURCE_PHASE_SOLVE_EXIT, RESOURCE_PHASE_LOG_UPLOAD_END, RESOURCE_PHASE_LOG_UPLOAD_START, RESOURCE_PHASE_AFTER_AGENT, RESOURCE_PHASE_RESTART_AFTER, RESOURCE_PHASE_AFTER_CLONE, RESOURCE_PHASE_SOLVE_START, RESOURCE_PHASE_RESTART_BEFORE];

function finiteNumber(value) {
  return Number.isFinite(value) ? value : null;
}

function clampPercent(value) {
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, value));
}

function readLinuxMemAvailableBytes(readMetric, platform = process.platform) {
  if (platform !== 'linux') return null;
  try {
    const text = readMetric('/proc/meminfo', 'utf8');
    const match = text.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
    if (!match) return null;
    return Number.parseInt(match[1], 10) * 1024;
  } catch {
    return null;
  }
}

function readTextFile(readMetric, filePath) {
  try {
    return String(readMetric(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function parseCgroupBytes(text) {
  const value = String(text ?? '').trim();
  if (!/^\d+$/.test(value)) return null;
  return Number.parseInt(value, 10);
}

function parseKeyedCounters(text) {
  const counters = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = line.trim().match(/^(\w+)\s+(\d+)$/);
    if (match) counters[match[1]] = Number.parseInt(match[2], 10);
  }
  return counters;
}

// Read only visible ancestors. In a private cgroup namespace the mount
// root is already the container. Never walk out of the controller mount.
function cgroupPaths(membership, version) {
  const root = version === 2 ? '/sys/fs/cgroup' : '/sys/fs/cgroup/memory';
  const path = String(membership)
    .split('\n')
    .find(line => (version === 2 ? line.startsWith('0::') : line.split(':')[1]?.split(',').includes('memory')))
    ?.replace(/^[^:]*:[^:]*:/, '');
  const dirs = [root];
  if (path?.startsWith('/') && !path.split('/').some(part => part === '.' || part === '..')) {
    for (const part of path.split('/').filter(Boolean)) dirs.push(dirs.at(-1) + '/' + part);
  }
  return dirs.reverse();
}

const memoryFiles = {
  2: ['max', 'current', 'events', 'peak'],
  1: ['limit_in_bytes', 'usage_in_bytes', 'oom_control', 'max_usage_in_bytes'],
};

/** Keep local OOM counters separate from the capacity shared with siblings. */
export function readCgroupMemory(readMetric, platform = process.platform) {
  if (platform !== 'linux' || typeof readMetric !== 'function') return null;
  const membership = readTextFile(readMetric, '/proc/self/cgroup');
  for (const version of [2, 1]) {
    const [max, current, events, peak] = memoryFiles[version];
    let leaf;
    const parents = [];
    const paths = cgroupPaths(membership, version);
    for (const path of paths) {
      const read = name => readTextFile(readMetric, path + '/memory.' + name);
      const limit = read(max);
      const used = read(current);
      if (limit === null && (used === null || version === 1)) continue;
      const value = parseCgroupBytes(limit);
      // v1 represents unlimited memory by a page-rounded LONG_MAX.
      const limitBytes = version === 1 && value >= 2 ** 60 ? null : value;
      const currentBytes = parseCgroupBytes(used);
      if (leaf) {
        if (limitBytes !== null) parents.push({ limitBytes, currentBytes });
        continue;
      }
      // If the process controller is hidden, the first readable parent may
      // include siblings. Never charge its kill counter to the task.
      const counts = path === paths[0] ? parseKeyedCounters(read(events)) : {};
      leaf = { version, path, limitBytes, currentBytes, peakBytes: parseCgroupBytes(read(peak)), oomEvents: version === 2 ? finiteNumber(counts.oom) : null, oomKills: finiteNumber(counts.oom_kill) };
    }
    if (leaf) return parents.length ? { ...leaf, parents } : leaf;
  }
  return null;
}

/**
 * Detect where the current process is running so the solve command can scope
 * per-task disk usage to the correct context (issue #2001).
 *
 * When solve runs inside a Docker/container isolation backend, the per-task
 * disk measurement must come from container-scoped signals (the cloned working
 * tree measured with `du` inside the container, plus the host-side
 * `docker inspect --size` writable-layer size) rather than the whole-VM
 * filesystem reported by `statfs('/')`. This helper makes that detection
 * explicit and observable in the solve log.
 *
 * It is intentionally defensive: any injected `hasIndicator`/`readMetric`
 * implementation that lacks a method or throws is treated as "signal absent"
 * rather than propagating an error, so callers never crash on detection.
 *
 * @returns {{ inContainer: boolean, runtime: string|null, indicators: string[] }}
 */
export function detectExecutionContext(options = {}) {
  const { hasIndicator = target => containerMarkers.has(target), readMetric = () => initCgroup, env = process.env, platform = process.platform } = options;

  const indicators = [];
  let runtime = null;

  const safeExists = target => {
    try {
      return typeof hasIndicator === 'function' ? hasIndicator(target) === true : false;
    } catch {
      return false;
    }
  };

  const safeRead = target => {
    try {
      return typeof readMetric === 'function' ? String(readMetric(target, 'utf8')) : '';
    } catch {
      return '';
    }
  };

  if (safeExists('/.dockerenv')) {
    indicators.push('/.dockerenv');
    runtime = runtime || 'docker';
  }
  if (safeExists('/run/.containerenv')) {
    indicators.push('/run/.containerenv');
    runtime = runtime || 'podman';
  }

  if (platform === 'linux') {
    const cgroup = safeRead('/proc/1/cgroup');
    if (cgroup) {
      if (/\bdocker\b/.test(cgroup)) {
        indicators.push('cgroup:docker');
        runtime = runtime || 'docker';
      }
      if (/kubepods/.test(cgroup)) {
        indicators.push('cgroup:kubepods');
        runtime = runtime || 'kubernetes';
      }
      if (/libpod|podman/.test(cgroup)) {
        indicators.push('cgroup:podman');
        runtime = runtime || 'podman';
      }
      if (/containerd/.test(cgroup)) {
        indicators.push('cgroup:containerd');
        runtime = runtime || 'containerd';
      }
    }
  }

  const envObj = env && typeof env === 'object' ? env : {};
  if (envObj.HIVE_MIND_ISOLATION || envObj.HIVE_MIND_CONTAINER) {
    indicators.push('env:hive-mind-isolation');
    runtime = runtime || 'container';
  }
  if (envObj.KUBERNETES_SERVICE_HOST) {
    indicators.push('env:kubernetes');
    runtime = runtime || 'kubernetes';
  }

  return {
    inContainer: indicators.length > 0,
    runtime,
    indicators,
  };
}

/**
 * Human-readable one-liner describing the detected execution context, used to
 * make the disk-usage scope explicit in the solve log.
 *
 * @param {ReturnType<typeof detectExecutionContext>} context
 * @returns {string}
 */
export function formatExecutionContextForLog(context) {
  const ctx = context || detectExecutionContext();
  if (ctx.inContainer) {
    const runtime = ctx.runtime || 'container';
    const detail = ctx.indicators.length ? ` (indicators: ${ctx.indicators.join(', ')})` : '';
    return `🧭 Execution context: ${runtime} container${detail} — per-task disk usage is scoped to this container.`;
  }
  return '🧭 Execution context: host (no container isolation detected) — per-task disk usage is scoped to the working tree.';
}

// All reads are asynchronous. The parsers below also accept in-memory
// snapshots from standalone CLI callers with their own filesystem adapter.
async function memoryMetrics() {
  const files = new Map();
  const readMetric = file => {
    if (!files.has(file)) throw new Error('Metric unavailable');
    return files.get(file);
  };
  if (process.platform !== 'linux') return readMetric;
  const read = async file => {
    try {
      files.set(file, await fs.readFile(file, 'utf8'));
    } catch {
      /* optional */
    }
  };
  await read('/proc/self/cgroup');
  const paths = ['/proc/meminfo'];
  for (const version of [2, 1]) {
    for (const root of cgroupPaths(files.get('/proc/self/cgroup'), version)) {
      for (const name of memoryFiles[version]) paths.push(root + '/memory.' + name);
    }
  }
  // Bound parallel reads even in a deeply nested service hierarchy.
  for (let i = 0; i < paths.length; i += 16) {
    await Promise.all(paths.slice(i, i + 16).map(read));
  }
  return readMetric;
}

export async function currentCgroupMemory() {
  return readCgroupMemory(await memoryMetrics());
}

export async function captureResourceSnapshot(options = {}) {
  const [readMetric, diskStats] = await Promise.all([
    memoryMetrics(),
    fs.statfs(options.diskPath || '/').then(
      stat => () => stat,
      error => () => {
        throw error;
      }
    ),
  ]);
  const snapshot = assembleResourceSnapshot({ ...options, fsImpl: { readMetric, diskStats } });
  if (snapshot.cgroupMemory && detectExecutionContext().inContainer) snapshot.topProcesses = await topProcesses();
  return snapshot;
}

export function assembleResourceSnapshot(options = {}) {
  const { phase = 'snapshot', diskPath = '/', now = () => new Date(), osImpl = os, fsImpl, processImpl = process, v8Impl = v8 } = options;

  const timestamp = (() => {
    try {
      return now().toISOString();
    } catch {
      return new Date().toISOString();
    }
  })();

  const load = (() => {
    try {
      const values = osImpl.loadavg();
      return {
        load1: finiteNumber(values[0]),
        load5: finiteNumber(values[1]),
        load15: finiteNumber(values[2]),
      };
    } catch {
      return { load1: null, load5: null, load15: null };
    }
  })();

  const cpuCount = (() => {
    try {
      const cpus = osImpl.cpus();
      return Array.isArray(cpus) ? cpus.length : null;
    } catch {
      return null;
    }
  })();

  const totalMemoryBytes = (() => {
    try {
      return finiteNumber(osImpl.totalmem());
    } catch {
      return null;
    }
  })();

  const freeMemoryBytes = (() => {
    try {
      return finiteNumber(osImpl.freemem());
    } catch {
      return null;
    }
  })();

  const cgroupMemory = (() => {
    try {
      return readCgroupMemory(fsImpl.readMetric?.bind(fsImpl), processImpl.platform || process.platform);
    } catch {
      return null;
    }
  })();

  const availableMemoryBytes = readLinuxMemAvailableBytes(fsImpl.readMetric?.bind(fsImpl), processImpl.platform || process.platform) ?? freeMemoryBytes;
  const usedMemoryBytes = totalMemoryBytes !== null && availableMemoryBytes !== null ? Math.max(0, totalMemoryBytes - availableMemoryBytes) : null;

  const processMemory = (() => {
    try {
      const usage = processImpl.memoryUsage();
      return {
        rssBytes: finiteNumber(usage.rss),
        heapUsedBytes: finiteNumber(usage.heapUsed),
        heapTotalBytes: finiteNumber(usage.heapTotal),
        externalBytes: finiteNumber(usage.external),
      };
    } catch {
      return { rssBytes: null, heapUsedBytes: null, heapTotalBytes: null, externalBytes: null };
    }
  })();

  // Issue #2189: the heap *limit* is the number that was missing. A process can
  // die of "JavaScript heap out of memory" with 10 GB of the machine still free,
  // so RSS against total RAM says nothing; used heap against `heap_size_limit`
  // says everything.
  const heapLimitBytes = (() => {
    try {
      return finiteNumber(v8Impl.getHeapStatistics().heap_size_limit);
    } catch {
      return null;
    }
  })();
  const heapUsedPercent = Number.isFinite(processMemory.heapUsedBytes) && Number.isFinite(heapLimitBytes) && heapLimitBytes > 0 ? clampPercent((processMemory.heapUsedBytes / heapLimitBytes) * 100) : null;

  const disk = (() => {
    const path = String(diskPath || '/');
    try {
      if (typeof fsImpl.diskStats !== 'function') {
        return { path, totalBytes: null, freeBytes: null, availableBytes: null, usedBytes: null, usedPercent: null, error: 'statfs unavailable' };
      }
      const stat = fsImpl.diskStats(path);
      const blockSize = fragment(stat);
      const blocks = Number(stat.blocks);
      const bfree = Number(stat.bfree);
      const bavail = Number(stat.bavail);
      const totalBytes = Number.isFinite(blockSize) && Number.isFinite(blocks) ? blockSize * blocks : null;
      const freeBytes = Number.isFinite(blockSize) && Number.isFinite(bfree) ? blockSize * bfree : null;
      const availableBytes = Number.isFinite(blockSize) && Number.isFinite(bavail) ? blockSize * bavail : freeBytes;
      const usedBytes = totalBytes !== null && freeBytes !== null ? Math.max(0, totalBytes - freeBytes) : null;
      const usedPercent = totalBytes && usedBytes !== null ? clampPercent((usedBytes / totalBytes) * 100) : null;
      return { path, totalBytes, freeBytes, availableBytes, usedBytes, usedPercent, error: null };
    } catch (error) {
      return {
        path,
        totalBytes: null,
        freeBytes: null,
        availableBytes: null,
        usedBytes: null,
        usedPercent: null,
        error: error?.message || String(error),
      };
    }
  })();

  return {
    phase: String(phase || 'snapshot'),
    timestamp,
    cpu: { ...load, cpuCount },
    memory: {
      totalBytes: totalMemoryBytes,
      freeBytes: freeMemoryBytes,
      availableBytes: availableMemoryBytes,
      usedBytes: usedMemoryBytes,
      processRssBytes: processMemory.rssBytes,
      processHeapUsedBytes: processMemory.heapUsedBytes,
      processHeapTotalBytes: processMemory.heapTotalBytes,
      processExternalBytes: processMemory.externalBytes,
      processHeapLimitBytes: heapLimitBytes,
      processHeapUsedPercent: heapUsedPercent,
    },
    cgroupMemory,
    disk,
  };
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '? B';
  const abs = Math.abs(bytes);
  if (abs >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (abs >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  if (abs >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

function formatNumber(value, decimals = 2) {
  return Number.isFinite(value) ? value.toFixed(decimals) : '?';
}

function encodeValue(value) {
  if (value === null || value === undefined) return 'null';
  return encodeURIComponent(String(value));
}

function numberField(name, value) {
  return Number.isFinite(value) ? `${name}=${value}` : `${name}=null`;
}

/**
 * Human-readable "used heap of the heap limit" summary. Issue #2189: this is the
 * single line that would have made the incident self-diagnosing.
 */
export function formatHeapUsage(memory) {
  const m = memory || {};
  if (!Number.isFinite(m.processHeapUsedBytes)) return 'unknown';
  const limit = Number.isFinite(m.processHeapLimitBytes) ? ` of ${formatBytes(m.processHeapLimitBytes)} limit` : '';
  const percent = Number.isFinite(m.processHeapUsedPercent) ? ` (${m.processHeapUsedPercent.toFixed(1)}%)` : '';
  return `${formatBytes(m.processHeapUsedBytes)} used${limit}${percent}`;
}

/**
 * True when the V8 heap is close enough to its own limit that the next big
 * allocation can abort the process (issue #2189).
 */
export function isHeapUnderPressure(memory, warnPercent = HEAP_PRESSURE_WARN_PERCENT) {
  const percent = memory?.processHeapUsedPercent;
  return Number.isFinite(percent) && percent >= warnPercent;
}

export function buildResourceMarker(snapshot) {
  const s = snapshot || {};
  const cpu = s.cpu || {};
  const memory = s.memory || {};
  const disk = s.disk || {};
  const agentState = s.agentState || null;
  const cgroup = s.cgroupMemory || null;
  return [
    RESOURCE_MARKER_PREFIX,
    `phase=${encodeValue(s.phase || 'snapshot')}`,
    `ts=${encodeValue(s.timestamp || new Date().toISOString())}`,
    numberField('load1', cpu.load1),
    numberField('load5', cpu.load5),
    numberField('load15', cpu.load15),
    numberField('cpuCount', cpu.cpuCount),
    numberField('memTotalBytes', memory.totalBytes),
    numberField('memAvailableBytes', memory.availableBytes),
    numberField('memUsedBytes', memory.usedBytes),
    numberField('processRssBytes', memory.processRssBytes),
    numberField('processHeapUsedBytes', memory.processHeapUsedBytes),
    numberField('processHeapTotalBytes', memory.processHeapTotalBytes),
    numberField('processExternalBytes', memory.processExternalBytes),
    numberField('processHeapLimitBytes', memory.processHeapLimitBytes),
    numberField('processHeapUsedPercent', memory.processHeapUsedPercent),
    `diskPath=${encodeValue(disk.path || '/')}`,
    numberField('diskTotalBytes', disk.totalBytes),
    numberField('diskAvailableBytes', disk.availableBytes),
    numberField('diskUsedBytes', disk.usedBytes),
    numberField('diskUsedPercent', disk.usedPercent),
    disk.error ? `error=${encodeValue(disk.error)}` : null,
    `mem=${encodeValue(`${formatBytes(memory.availableBytes)} available / ${formatBytes(memory.totalBytes)} total`)}`,
    `heap=${encodeValue(formatHeapUsage(memory))}`,
    `disk=${encodeValue(`${formatBytes(disk.availableBytes)} available / ${formatBytes(disk.totalBytes)} total`)}`,
    // Issue #2186: only emitted when the agent state was actually measured, so
    // markers written before this existed keep parsing byte-for-byte the same.
    agentState ? `agentStatePath=${encodeValue(agentState.path)}` : null,
    agentState ? numberField('agentStoreCount', finiteNumber(agentState.count)) : null,
    agentState ? numberField('agentStoreBytes', finiteNumber(agentState.bytes)) : null,
    agentState?.truncated ? 'agentStoreTruncated=1' : null,
    // Issue #2498: the same, for the cgroup the OOM killer acts on.
    ...(cgroup ? [numberField('cgroupVersion', cgroup.version), numberField('cgroupMemLimitBytes', cgroup.limitBytes), numberField('cgroupMemCurrentBytes', cgroup.currentBytes), numberField('cgroupMemPeakBytes', cgroup.peakBytes), numberField('cgroupOomEvents', cgroup.oomEvents), numberField('cgroupOomKills', cgroup.oomKills)] : []),
  ]
    .filter(Boolean)
    .join(' ');
}

function parseNumber(value) {
  if (value === 'null' || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseMarkerLine(line) {
  const idx = line.indexOf(RESOURCE_MARKER_PREFIX);
  if (idx < 0) return null;
  const payload = line.slice(idx + RESOURCE_MARKER_PREFIX.length).trim();
  const parts = payload.split(/\s+/).filter(Boolean);
  const fields = {};
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    fields[part.slice(0, eq)] = part.slice(eq + 1);
  }
  const phase = decodeURIComponent(fields.phase || 'snapshot');
  return {
    phase,
    timestamp: decodeURIComponent(fields.ts || ''),
    cpu: {
      load1: parseNumber(fields.load1),
      load5: parseNumber(fields.load5),
      load15: parseNumber(fields.load15),
      cpuCount: parseNumber(fields.cpuCount),
    },
    memory: {
      totalBytes: parseNumber(fields.memTotalBytes),
      availableBytes: parseNumber(fields.memAvailableBytes),
      usedBytes: parseNumber(fields.memUsedBytes),
      processRssBytes: parseNumber(fields.processRssBytes),
      processHeapUsedBytes: parseNumber(fields.processHeapUsedBytes),
      processHeapTotalBytes: parseNumber(fields.processHeapTotalBytes),
      processExternalBytes: parseNumber(fields.processExternalBytes),
      processHeapLimitBytes: parseNumber(fields.processHeapLimitBytes),
      processHeapUsedPercent: parseNumber(fields.processHeapUsedPercent),
    },
    disk: {
      path: decodeURIComponent(fields.diskPath || '/'),
      totalBytes: parseNumber(fields.diskTotalBytes),
      availableBytes: parseNumber(fields.diskAvailableBytes),
      usedBytes: parseNumber(fields.diskUsedBytes),
      usedPercent: parseNumber(fields.diskUsedPercent),
      error: fields.error ? decodeURIComponent(fields.error) : null,
    },
    // Issue #2186: absent in markers produced before agent state was measured,
    // and absent on hosts where the agent data home does not exist.
    agentState: fields.agentStatePath
      ? {
          path: decodeURIComponent(fields.agentStatePath),
          count: parseNumber(fields.agentStoreCount),
          bytes: parseNumber(fields.agentStoreBytes),
          truncated: fields.agentStoreTruncated === '1',
        }
      : null,
    // Issue #2498: absent in markers written before cgroup memory was read.
    cgroupMemory:
      fields.cgroupVersion !== undefined
        ? {
            version: parseNumber(fields.cgroupVersion),
            limitBytes: parseNumber(fields.cgroupMemLimitBytes),
            currentBytes: parseNumber(fields.cgroupMemCurrentBytes),
            peakBytes: parseNumber(fields.cgroupMemPeakBytes),
            oomEvents: parseNumber(fields.cgroupOomEvents),
            oomKills: parseNumber(fields.cgroupOomKills),
          }
        : null,
  };
}

export function parseResourceMarkers(logText) {
  if (typeof logText !== 'string' || !logText) return { markers: [], byPhase: {} };
  const markers = [];
  const byPhase = {};
  for (const line of logText.split(/\r?\n/)) {
    const marker = parseMarkerLine(line);
    if (!marker) continue;
    markers.push(marker);
    byPhase[marker.phase] = marker;
  }
  return { markers, byPhase };
}

export function selectBestDiskResourceMarker(parsed) {
  const byPhase = parsed?.byPhase || {};
  for (const phase of RESOURCE_PHASES_BY_PREFERENCE) {
    const marker = byPhase[phase];
    if (Number.isFinite(marker?.disk?.usedBytes)) return marker;
  }
  const markers = Array.isArray(parsed?.markers) ? parsed.markers : [];
  for (let i = markers.length - 1; i >= 0; i--) {
    if (Number.isFinite(markers[i]?.disk?.usedBytes)) return markers[i];
  }
  return null;
}

export function formatResourceSnapshotForLog(snapshot, label = null) {
  const s = snapshot || {};
  const phaseLabel = label || String(s.phase || 'snapshot').replace(/_/g, ' ');
  const cpu = s.cpu || {};
  const memory = s.memory || {};
  const disk = s.disk || {};
  const lines = [`📈 Resource usage (${phaseLabel}):`, `   CPU load: ${formatNumber(cpu.load1)} ${formatNumber(cpu.load5)} ${formatNumber(cpu.load15)}${Number.isFinite(cpu.cpuCount) ? ` (${cpu.cpuCount} CPUs)` : ''}`, `   Memory: ${formatBytes(memory.availableBytes)} available / ${formatBytes(memory.totalBytes)} total (${formatBytes(memory.usedBytes)} used)`, `   Process RSS: ${formatBytes(memory.processRssBytes)}, V8 heap: ${formatHeapUsage(memory)}`, `   Disk (${disk.path || '/'}): ${formatBytes(disk.availableBytes)} available / ${formatBytes(disk.totalBytes)} total${Number.isFinite(disk.usedPercent) ? ` (${disk.usedPercent.toFixed(1)}% used)` : ''}`];
  // Issue #2186: `/` alone hid ~5 GB/h of agent snapshot growth under
  // `~/.local/share`, so name the directory that is actually filling up.
  if (s.agentState?.truncated && !s.agentState.count) {
    lines.push('   Agent snapshot stores unavailable. Check data directory permissions.');
  } else if (s.agentState && Number(s.agentState.count) > 0) {
    lines.push(`   Agent snapshot stores (${s.agentState.path}): ${s.agentState.count} store(s), ${formatBytes(s.agentState.bytes)}${s.agentState.truncated ? '+ (measurement truncated)' : ''}`);
  }
  if (s.topProcesses?.length) lines.push('   Top processes by RSS: ' + describeProcesses(s.topProcesses));
  const cgroup = s.cgroupMemory || null;
  if (cgroup) {
    const limit = Number.isFinite(cgroup.limitBytes) ? `${formatBytes(cgroup.limitBytes)} limit` : 'no limit of its own';
    const peak = Number.isFinite(cgroup.peakBytes) ? `, peak ${formatBytes(cgroup.peakBytes)}` : '';
    const kills = Number.isFinite(cgroup.oomKills) ? `; processes killed by the OOM killer so far: ${cgroup.oomKills}` : '';
    lines.push(`   Container memory (cgroup v${cgroup.version}): ${formatBytes(cgroup.currentBytes)} used of ${limit}${peak}${kills}`);
    if (hasKills(cgroup)) lines.push(`   ⚠️  The kernel OOM killer has killed ${cgroup.oomKills} process(es) in this container's cgroup${Number.isFinite(cgroup.oomEvents) ? `; memory.events oom=${cgroup.oomEvents}` : ''}`);
  }
  if (isHeapUnderPressure(memory)) lines.push(`   ⚠️  V8 heap is at ${memory.processHeapUsedPercent.toFixed(1)}% of its limit — a further allocation can abort the process with "JavaScript heap out of memory"`);
  if (disk.error) lines.push(`   Disk probe error: ${disk.error}`);
  lines.push(buildResourceMarker(snapshot));
  return lines.join('\n');
}

export async function recordResourceSnapshot({ phase, log, diskPath = '/', label = null, capture = captureResourceSnapshot, logExecutionContext = false, detectContext = detectExecutionContext, measureAgentState = measureAgentSnapshotUsage } = {}) {
  if (typeof log !== 'function') return null;
  try {
    // Issue #2001: optionally report the execution context (host vs container)
    // so it is explicit that per-task disk usage is scoped to the container.
    if (logExecutionContext) {
      try {
        await log(formatExecutionContextForLog(detectContext()));
      } catch {
        /* context detection is best-effort and must never block the snapshot */
      }
    }
    const snapshot = await capture({ phase, diskPath });
    // Issue #2186: agent state lives outside `diskPath` and needs the file
    // system, so it is measured separately and stays best-effort — a missing or
    // unreadable agent data home must never cost us the rest of the snapshot.
    if (typeof measureAgentState === 'function') {
      try {
        const agentState = await measureAgentState();
        if (agentState && (Number(agentState.count) > 0 || agentState.truncated)) snapshot.agentState = agentState;
      } catch {
        snapshot.agentState = { truncated: true, path: 'unknown', count: null, bytes: null };
      }
    }
    await log(formatResourceSnapshotForLog(snapshot, label));
    return snapshot;
  } catch (error) {
    await log(`⚠️  Resource usage measurement failed (${phase || 'snapshot'}): ${error?.message || error}`, { level: 'warning', verbose: true });
    return null;
  }
}

export function summarizeResourceSnapshot(snapshot) {
  if (!snapshot) return null;
  const cpu = snapshot.cpu || {};
  const memory = snapshot.memory || {};
  const disk = snapshot.disk || {};
  return {
    phase: snapshot.phase || null,
    timestamp: snapshot.timestamp || null,
    cpu: {
      load1: cpu.load1,
      load5: cpu.load5,
      load15: cpu.load15,
      cpuCount: cpu.cpuCount,
    },
    memory: {
      totalBytes: memory.totalBytes,
      availableBytes: memory.availableBytes,
      usedBytes: memory.usedBytes,
      processRssBytes: memory.processRssBytes,
      processHeapUsedBytes: memory.processHeapUsedBytes,
      processHeapLimitBytes: memory.processHeapLimitBytes,
      processHeapUsedPercent: memory.processHeapUsedPercent,
    },
    disk: {
      path: disk.path,
      totalBytes: disk.totalBytes,
      availableBytes: disk.availableBytes,
      usedBytes: disk.usedBytes,
      usedPercent: disk.usedPercent,
      error: disk.error || null,
    },
  };
}
