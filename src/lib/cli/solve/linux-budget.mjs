import { cgroupBudget } from './cgroup-budget.mjs';
import fs from 'node:fs/promises';
import { currentCgroupMemory } from './resource-sampling.mjs';

const mb = bytes => Math.floor(bytes / 2 ** 20);

export async function linuxBudget({ read = path => fs.readFile(path, 'utf8'), cgroup } = {}) {
  const raw = await read('/proc/meminfo');
  const bytes = key => Number(raw.match(new RegExp('^' + key + ':\\s+(\\d+)', 'm'))?.[1]) * 1024;
  const host = bytes('MemAvailable');
  if (!Number.isFinite(host)) throw new Error('Host memory availability unknown');
  const group = cgroup === undefined ? await currentCgroupMemory() : cgroup;
  const { limitBytes: limit, headroom: available } = cgroupBudget(group);
  const capped = Number.isFinite(limit) && limit > 0;
  if (capped && available === null) throw new Error('Cgroup memory usage unknown');
  const headroom = capped ? available : Infinity;
  let swapTotal = bytes('SwapTotal') || 0;
  let swapFree = bytes('SwapFree') || 0;
  if (capped && group.parents?.length) {
    // A leaf swap allowance cannot establish that its parents permit it.
    swapTotal = 0;
    swapFree = 0;
  } else if (capped) {
    // Conservative admission budget. Do not credit host swap when the
    // cgroup has no separate, verified allowance beyond its RAM budget.
    const metric = async name => {
      try {
        const value = String(await read(group.path + '/' + name)).trim();
        return value === 'max' ? Infinity : /^\d+$/.test(value) ? Number(value) : null;
      } catch {
        return null;
      }
    };
    const v2 = group.version === 2;
    const maximum = await metric(v2 ? 'memory.swap.max' : 'memory.memsw.limit_in_bytes');
    const used = await metric(v2 ? 'memory.swap.current' : 'memory.memsw.usage_in_bytes');
    const allowance = maximum === limit || maximum === null || used === null ? 0 : Math.max(0, v2 ? maximum : maximum - limit);
    swapTotal = Math.min(swapTotal, allowance);
    swapFree = allowance ? Math.min(swapFree, Math.max(0, allowance - Math.max(0, v2 ? used : used - group.currentBytes))) : 0;
  }
  const availableMB = mb(Math.min(host, headroom));
  const source = capped ? 'cgroup ' + mb(limit) + ' MB limit, ' + (host < headroom ? 'host' : 'cgroup') + ' constrained' : 'host';
  return { availableMB, totalMB: mb(Math.min(bytes('MemTotal'), capped ? limit : Infinity)), source, capped, swapAvailableMB: mb(swapFree), swapInfo: swapTotal ? mb(swapTotal) + 'MB (' + mb(swapTotal - swapFree) + 'MB used)' : 'none' };
}

export function workerMemoryWarning(limit, workers) {
  // 2 GiB is advisory. Preserve the operator's concurrency even at a small cap.
  if (!(workers > 1 && limit > 0 && limit / workers < 2 * 2 ** 30)) return null;
  return '⚠️ Container memory shared by ' + workers + ' workers allows ' + (limit / workers / 2 ** 30).toFixed(2) + ' GiB each, below the recommended 2 GiB. Increase the memory limit or reduce --concurrency.';
}

export async function warnWorkerMemory(workers, log) {
  const warning = workerMemoryWarning(cgroupBudget(await currentCgroupMemory()).limitBytes, workers);
  if (warning) await log(warning);
}
