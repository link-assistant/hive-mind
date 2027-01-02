import { fragment } from '../../../lib/resources/fragment.mjs';
import { readFileSync, statfsSync } from 'node:fs';
import { dirname } from 'node:path';

const mib = 1024 ** 2;

export function memoryAvailable(read = readFileSync) {
  const memory = Number(/^MemAvailable:\s+(\d+)\s+kB\b/m.exec(read('/proc/meminfo', 'utf8'))?.[1]) * 1024;
  if (!Number.isSafeInteger(memory)) throw new Error('Could not measure available Linux memory.');
  let available = memory;
  const groups = read('/proc/self/cgroup', 'utf8').trimEnd().split('\n');
  const unified = groups.filter(line => line.startsWith('0::'));
  if (!groups.every(line => /^\d+:[^:]*:\//.test(line)) || unified.length > 1) throw new Error('Invalid cgroup inventory.');
  if (unified.length) {
    const scope = unified[0].slice(3);
    if (scope.split('/').includes('..')) throw new Error('Invalid cgroup scope.');
    for (let group = scope; ; group = dirname(group)) {
      const directory = '/sys/fs/cgroup' + (group === '/' ? '' : group);
      let limit = 'max';
      try {
        limit = read(`${directory}/memory.max`, 'utf8').trim();
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        read(`${directory}/cgroup.controllers`, 'utf8');
      }
      if (limit !== 'max') {
        const used = read(`${directory}/memory.current`, 'utf8').trim();
        if (![limit, used].every(value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)))) throw new Error('Could not measure cgroup memory headroom.');
        available = Math.min(available, Math.max(Number(limit) - Number(used), 0));
      }
      if (group === '/') break;
    }
  }
  return Math.floor(available / mib);
}

export function storageAvailable(path) {
  const volumeStats = statfsSync(path);
  const bsize = fragment(volumeStats);
  const { bavail, files, ffree } = volumeStats;
  if (![bsize, bavail, files, ffree, bsize * bavail].every(value => Number.isSafeInteger(value) && value >= 0) || !bsize) throw new Error('Could not measure storage headroom.');
  return { availableBytes: bsize * bavail, freeInodes: files > 0 ? ffree : null };
}

export function verifyMemory(minimum) {
  if (!Number.isSafeInteger(minimum) || minimum < 128) throw new Error('Invalid minimum memory requirement.');
  const availableMiB = memoryAvailable();
  if (availableMiB < minimum) throw new Error(`Available memory is ${availableMiB} MiB. This policy requires ${minimum} MiB.`);
  return availableMiB;
}
