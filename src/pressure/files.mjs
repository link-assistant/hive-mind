import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { opendir, lstat, realpath } from 'node:fs/promises';

// Count allocated blocks in private, non-layer files. Keep shared inodes
// in the host slope only. Do not recurse through a checkout or a cache.
export async function taskFiles(sessions, home = homedir()) {
  const owners = new Map();
  const record = async (file, id, role) => {
    try {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || !Number.isSafeInteger(stat.blocks) || stat.blocks < 0) return;
      const key = stat.dev + '/' + stat.ino;
      const prior = owners.get(key);
      if (!owners.has(key)) owners.set(key, { id, dev: String(stat.dev), role, bytes: stat.blocks * 512 });
      else if (prior?.id !== id) owners.set(key, null);
    } catch {
      /* A missing sample is never a zero measurement. */
    }
  };
  for (const { sessionName, sessionInfo: i } of sessions) {
    const id = i.observedContainerId;
    if (!id || i.paused) continue;
    if (typeof i.logPath === 'string' && isAbsolute(i.logPath)) await record(i.logPath, id, 'logs');
    const base = (i.dockerContainerName || i.containerName || sessionName).replace(/(?:-resume-\d+)+$/, '');
    if (i.tool !== 'codex' || !/^[\w][\w.-]{0,127}$/.test(base)) continue;
    const dir = join(home, '.codex', '.hive-mind-sqlite-forks', base, 'work');
    try {
      if ((await realpath(dir)) !== dir) continue;
      let count = 0;
      for await (const entry of await opendir(dir)) {
        if (++count > 64) break;
        if (entry.isFile() && /\.sqlite(?:-(wal|journal|shm))?$/.test(entry.name)) await record(join(dir, entry.name), id, 'database');
      }
    } catch {
      /* A fork can be retired concurrently. */
    }
  }
  const result = new Map();
  for (const entry of owners.values()) {
    if (!entry) continue;
    const { id, dev, role, bytes } = entry;
    const totals = result.get(id) || [];
    const prior = totals.find(row => row.dev === dev && row.role === role);
    if (prior) prior.bytes += bytes;
    else totals.push({ role, dev, bytes });
    result.set(id, totals);
  }
  return result;
}

export function diskActivity(row, layer, files) {
  // The physical service describes named roles, while the bot can match
  // its own filesystems directly by device. Never add VM and host totals.
  const remote = row.id.startsWith('host-');
  const roles = row.roles || [];
  const useLayer = !roles.length || roles.some(role => ['image', 'docker', 'root', 'system'].includes(role));
  const sources = useLayer ? [layer] : [];
  for (const file of files) if (remote ? roles.includes(file.role) : row.id.endsWith('-' + file.dev)) sources.push(file);
  const sum = key => {
    const known = sources.map(item => item[key]).filter(Number.isFinite);
    if (known.length) return known.reduce((total, value) => total + value, 0);
  };
  return { rate: sum('rate'), peak: sum('peak') };
}
