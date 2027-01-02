import { fragment } from '../lib/resources/fragment.mjs';
import { darwinCounters } from './darwin.mjs';
import { stat, statfs } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { tmpdir, homedir } from 'node:os';
import { cpuProbe, memoryProbe, probes, storage } from '../lib/resources/resource-probes.mjs';

export const interval = 5000;
export const defaultPaths = { state: homedir(), temporary: tmpdir(), system: '/' };

export async function filesystems(paths, inspect = async path => [await stat(path), await statfs(path)]) {
  const volumes = new Map();
  const gaps = [];
  for (const [name, path] of Object.entries(paths)) {
    try {
      const [{ dev }, stats] = await inspect(path);
      const { blocks, bfree, bavail, files, ffree } = stats;
      const bsize = fragment(stats);
      if (!(bavail >= 0 && bavail <= bfree && bfree <= blocks)) throw new Error('Invalid filesystem counters');
      const id = String(dev);
      const row = storage(blocks * bsize, (blocks - bfree) * bsize, Math.max(0, bavail) * bsize);
      const prior = volumes.get(id);
      const inodes = files > 0 && ffree >= 0 && ffree <= files ? { files, freeFiles: ffree } : {};
      if (!inodes.files) gaps.push(name + '.inodes');
      // Byte and inode limits can be tighter on different paths in the same pool.
      const bytes = prior && prior.availableBytes <= row.availableBytes ? prior : row;
      const restrictive = prior?.files && (!inodes.files || prior.freeFiles / prior.files <= inodes.freeFiles / inodes.files) ? { files: prior.files, freeFiles: prior.freeFiles } : inodes;
      volumes.set(id, { ...bytes, ...restrictive, id, roles: [...(prior?.roles || []), name] });
    } catch {
      gaps.push(name);
    }
  }
  return { volumes: [...volumes.values()], gaps };
}

export function counters(raw, network) {
  const rows = [];
  for (const line of raw.split('\n')) {
    const parts = line.trim().split(/[:\s]+/);
    if (network && (parts.length !== 17 || parts[0] === 'lo')) continue;
    if (!network && (parts.length < 14 || /^(loop|ram)/.test(parts[2]))) continue;
    const device = parts[network ? 0 : 2];
    const values = network ? { rxBytes: +parts[1], txBytes: +parts[9], errors: +parts[3] + +parts[11], drops: +parts[4] + +parts[12] } : { readBytes: +parts[5] * 512, writtenBytes: +parts[9] * 512, busyMs: +parts[12] };
    if (/^[\w.-]{1,32}$/.test(device) && Object.values(values).every(v => Number.isSafeInteger(v) && v >= 0)) rows.push({ device, ...values });
  }
  if (!rows.length || rows.length > 64) throw new Error('Device counters unavailable');
  return rows;
}

export function gpuCounters(raw) {
  const devices = new Set();
  const rows = raw.split('\n').map(line => {
    const [index, percent, total, used] = line.split(',').map(value => Number(value.trim() || NaN));
    const totalBytes = total * 2 ** 20;
    const usedBytes = used * 2 ** 20;
    if (!Number.isSafeInteger(index) || index < 0 || devices.has(index) || !Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(usedBytes) || !Number.isFinite(percent) || percent < 0 || percent > 100 || used > total || used < 0 || total <= 0) throw new Error('Invalid GPU counters');
    devices.add(index);
    return { index, percent, totalBytes, usedBytes };
  });
  if (rows.length > 32) throw new Error('GPU limit');
  return rows;
}

export async function sample({ host, paths = {}, gpu }, sequence, previous, io = probes('host', false)) {
  const { volumes, gaps } = await filesystems({ ...defaultPaths, ...paths });
  const result = { version: 1, host, scope: 'host', interval, sequence, timestamp: Date.now(), monotonic: performance.now(), volumes, gaps };
  if (volumes.length) result.disk = volumes.reduce((a, b) => (a.availableBytes < b.availableBytes ? a : b));
  const collect = {
    cpu: () => cpuProbe(io),
    memory: () => memoryProbe(io),
    swap: async () => {
      const text = await io.read('/proc/meminfo');
      const totalBytes = Number(text.match(/^SwapTotal:\s+(\d+)/m)?.[1]) * 1024;
      const availableBytes = Number(text.match(/^SwapFree:\s+(\d+)/m)?.[1]) * 1024;
      if (!(availableBytes >= 0 && totalBytes >= availableBytes)) throw new Error('Missing swap');
      return { totalBytes, availableBytes };
    },
    network: async () => counters(await io.read('/proc/net/dev'), true),
    io: async () => counters(await io.read('/proc/diskstats'), false),
  };
  for (const name of ['memory', 'io'])
    collect[name + 'Pressure'] = async () => {
      const value = Number((await io.read('/proc/pressure/' + name)).match(/^some avg10=([\d.]+)/m)?.[1]);
      if (!Number.isFinite(value)) throw new Error('Missing pressure');
      return value;
    };
  if (process.platform === 'darwin') {
    delete collect.memoryPressure;
    delete collect.ioPressure;
    gaps.push('ioPressure');
    Object.assign(collect, darwinCounters(io));
  }
  if (gpu) collect.gpu = async () => gpuCounters(await io.command('/usr/bin/nvidia-smi', '--query-gpu=index,utilization.gpu,memory.total,memory.used', '--format=csv,noheader,nounits'));
  else gaps.push('gpu');
  await Promise.all(
    Object.entries(collect).map(async ([name, get]) => {
      try {
        result[name] = await get();
      } catch {
        gaps.push(name);
      }
    })
  );
  const seconds = (result.monotonic - previous?.monotonic) / 1000;
  for (const group of ['network', 'io']) {
    for (const row of result[group] || []) {
      const old = previous?.[group]?.find(item => item.device === row.device);
      for (const key of Object.keys(row)) if (key.endsWith('Bytes') && seconds > 0 && row[key] >= old?.[key]) row[key + 'PerSecond'] = Math.round((row[key] - old[key]) / seconds);
    }
  }
  return result;
}
