import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const DEFAULT_MEMORY_PERCENT = (Math.sqrt(5) - 1) * 50;

export function managedMemory(input = {}, env = process.env) {
  const override = input?.memory || env.TELEGRAM_CONTAINER_MEMORY;
  if (override) return { ...input, memory: override };
  const initial = Number(env.TELEGRAM_CONTAINER_MEMORY_INITIAL_PERCENT || DEFAULT_MEMORY_PERCENT);
  const floor = Number(env.TELEGRAM_CONTAINER_MEMORY_FLOOR_PERCENT || 50);
  const step = Number(env.TELEGRAM_CONTAINER_MEMORY_STEP_PERCENT || 2);
  const adaptive = env.TELEGRAM_CONTAINER_MEMORY_ADAPTIVE || 'true';
  if (!(initial <= 100 && initial >= floor && floor >= 50 && step > 0 && step <= 50 && /^(?:true|false|1|0)$/i.test(adaptive))) throw new Error('Invalid automatic Docker memory policy');
  return { ...input, memory: initial + '%', memoryPolicy: { initial, floor, step, adaptive: /^(?:1|true)$/i.test(adaptive), attempt: 0, source: 'automatic' } };
}

// Count a counter advance once. A repeated sticky Docker flag or exit 137
// without new evidence must never change another generation's budget.
export function afterOom(requested, { container, kills, main = false, event, execution, run } = {}) {
  const policy = requested?.memoryPolicy;
  if (!policy?.adaptive || !container || !event) return requested;
  // docker start creates a new cgroup even when the execution UUID and
  // container name survive. Only a newer, numbered attempt resets the
  // counter for that execution. The bot's retry budget can change while
  // delivering an old completion, so it cannot identify the attempt.
  const numbered = execution && Number.isSafeInteger(run) && run > 0;
  const sameExecution = numbered && policy.execution === execution;
  if (sameExecution && run <= policy.run) return requested;
  const newRun = numbered && (!sameExecution || run > policy.run);
  if (!newRun && policy.event === event) return requested;
  const counter = Number.isSafeInteger(kills) && kills > 0 ? kills : 0;
  const previous = !newRun && policy.container === container ? policy.kills || 0 : 0;
  if (!main && counter <= previous) return requested;
  const attempt = policy.attempt + 1;
  const percent = Math.max(policy.floor, policy.initial - attempt * policy.step);
  return { ...requested, memory: percent + '%', memoryPolicy: { ...policy, ...(numbered && { execution, run }), container, kills: counter, event, attempt, reason: main ? 'main process OOM' : 'cgroup OOM kill' } };
}

export function effectiveMemory(...bounds) {
  const finite = bounds.filter(n => Number.isSafeInteger(n) && n > 0);
  if (!finite.length) throw new Error('Docker memory capacity unavailable');
  return Math.min(...finite);
}

async function dockerRead(args) {
  const { stdout } = await promisify(execFile)('docker', args, { timeout: 10000, maxBuffer: 16384 });
  return stdout.trim();
}

const readCgroupFile = path => readFile(path, 'utf8');

async function readParent(file, read) {
  if (!file.startsWith('/sys/fs/cgroup/') || file.includes('..') || !/\/memory\.(?:max|limit_in_bytes)$/.test(file)) throw new Error('Invalid parent cgroup');
  const raw = (await read(file)).trim();
  if (raw === 'max') return Infinity;
  if (!/^\d+$/.test(raw) || !Number(raw)) throw new Error('Missing parent memory limit');
  return Number(raw);
}

// Only trust a host cgroup path that belongs to this Docker container.
// Skip the leaf itself (it may still carry the previous task limit).
export async function ancestorLimits(pid, id, read = readCgroupFile, paths = []) {
  const limits = [];
  if (!/^[1-9]\d*$/.test(pid) || !/^[a-f0-9]{64}$/.test(id)) return limits;
  try {
    for (const line of (await read('/proc/' + pid + '/cgroup')).split('\n')) {
      const [, controllers, path] = line.split(':');
      if (!path?.startsWith('/') || !path.includes(id) || path.includes('..') || (controllers && !controllers.split(',').includes('memory'))) continue;
      // The init process may itself be in a child scope below Docker.
      const parts = path.split('/');
      const leaf = parts.findIndex(part => part === id || part === 'docker-' + id + '.scope');
      if (leaf < 1) continue;
      let parent = parts.slice(0, leaf).join('/') || '/';
      while (parent !== '/') {
        const file = controllers ? 'memory.limit_in_bytes' : 'memory.max';
        try {
          const location = join('/sys/fs/cgroup', controllers ? 'memory' : '', parent, file);
          limits.push(await readParent(location, read));
          paths.push(location);
        } catch {
          /* no memory controller here */
        }
        parent = dirname(parent);
      }
    }
  } catch {
    /* Docker VM or a different PID namespace */
  }
  return limits;
}

export async function runtimeMemory(container, host, read = dockerRead, { memoryParents, readCgroup = readCgroupFile, remember } = {}) {
  const engine = Number(await read(['info', '--format', '{{.MemTotal}}']));
  if (!Number.isSafeInteger(engine) || engine <= 0) throw new Error('Docker engine memory capacity unavailable');
  const [pid, id] = (await read(['inspect', '--format', '{{.State.Pid}} {{.Id}}', container])).split(' ');
  // Docker returns PID 0 after exit. Retain only the control files we
  // could actually read, and sample them again for this same container.
  const paths = [];
  const bounds = await ancestorLimits(pid, id, readCgroup, paths);
  if (memoryParents) {
    if (id !== memoryParents.id) throw new Error('Recovery container identity changed');
    for (const file of memoryParents.paths) {
      if (paths.includes(file)) continue;
      try {
        bounds.push(await readParent(file, readCgroup));
        paths.push(file);
      } catch {
        throw new Error('Cannot verify the parent cgroup memory limit');
      }
    }
  }
  if (paths.length) remember?.({ id, paths });
  return effectiveMemory(host, engine, ...bounds);
}

export const readLimit = 'cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes';
export async function verifiedLimit(container, expected, read = dockerRead) {
  const value = Number(await read(['exec', container, 'sh', '-c', readLimit]));
  if (!Number.isSafeInteger(value) || value <= 0 || value > expected || expected - value >= 65536) throw new Error('Docker cgroup RAM limit could not be verified');
  return value;
}

export function guardedResume(command, limit, capacity, automatic = true) {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Missing resume RAM limit');
  const serial = automatic ? 'CARGO_BUILD_JOBS=1 CMAKE_BUILD_PARALLEL_LEVEL=1 ' : '';
  return `limit=$( ${readLimit} ) && [ "$limit" -le ${limit} ] && [ "$limit" -gt ${Math.max(0, limit - 65536)} ] || exit 125; export ${serial}HIVE_TASK_CAPACITY=${Number.isSafeInteger(capacity) ? capacity : ''}; ${command}`;
}

// Capacity determines a ceiling. Current free memory only affects admission.
// Keep a reserve for the host and ask a serial recovery to fit a smaller
// working set. Once a task has failed at its floor, require operator action.
export function recoveryAdmission(limits, { availableBytes, peakBytes, hostBytes } = {}) {
  const policy = limits?.requested?.memoryPolicy;
  if (!policy?.attempt) return { ok: true };
  const capacity = limits.capacityBytes;
  const automaticFloor = policy.initial - (policy.attempt - 1) * policy.step <= policy.floor;
  const nextLimit = Math.floor((capacity * parseFloat(limits.requested.memory)) / 100);
  const reserve = Math.ceil((hostBytes || capacity) * 0.1);
  const needed = Math.ceil(Math.min(peakBytes || nextLimit, nextLimit) / 2);
  const sample = { availableBytes, reserve, needed, peakBytes, nextLimit };
  if (automaticFloor) return { ...sample, exhausted: true, ok: false, reason: 'Previous recovery exhausted the automatic RAM floor. Reduce the workload or configure a larger limit before resuming.' };
  if (!Number.isFinite(availableBytes) || !Number.isFinite(needed) || needed <= 0) return { ...sample, ok: false, reason: 'Recovery deferred until host memory headroom can be verified.' };
  if (availableBytes - reserve < needed) return { ...sample, ok: false, reason: 'Insufficient host memory for a serial recovery. Free memory before resuming.' };
  return { ...sample, ok: true };
}

export async function checkRecoveryMemory(limits) {
  const memory = await readFile('/proc/meminfo', 'utf8').catch(() => '');
  const read = field => Number(new RegExp('^' + field + ':\\s+(\\d+)', 'm').exec(memory)?.[1]) * 1024;
  return recoveryAdmission(limits, { availableBytes: read('MemAvailable'), hostBytes: read('MemTotal'), peakBytes: limits?.lastPeakBytes });
}
