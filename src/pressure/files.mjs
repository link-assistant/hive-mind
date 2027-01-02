import { homedir } from 'node:os';
import { join, isAbsolute, dirname } from 'node:path';
import { opendir, lstat, realpath } from 'node:fs/promises';
import { filesystems } from '../host-metrics/sample.mjs';
import { hasUseRouterFlag } from '../lib/router/isolation.mjs';
import { toolDataMount } from '../lib/agents/tools/runtime/data-mounts.mjs';
import { codexTaskStorage, DOCKER_ISOLATION_TOOL_MOUNTS, toolMountSource } from '../lib/docker/isolation/mounts.mjs';

function projection({ sessionName, sessionInfo: i }, homeDir, env) {
  const sessionId = (i.dockerContainerName || i.containerName || sessionName).replace(/(?:-resume-\d+)+$/, '');
  return codexTaskStorage({ sessionId, homeDir, env: i.privateCodex ? { ...env, HIVE_MIND_CODEX_SQLITE_MODE: 'changes' } : env });
}

// Inspect bot-visible paths only. Group identical paths before statfs and
// map each device back to its writers without publishing any path names.
export async function localFilesystems(sessions, paths, env = process.env, inspect) {
  const roots = new Map();
  function add(role, path, execution) {
    if (!isAbsolute(path)) throw new Error('Expected absolute mount path');
    const entry = roots.get(path) || { roles: new Set(), writers: new Set() };
    entry.roles.add(role);
    if (execution) entry.writers.add(execution);
    else entry.global = true;
    roots.set(path, entry);
  }
  for (const [role, path] of Object.entries(paths)) add(role, path);
  const gaps = new Set();
  for (const session of sessions) {
    const { sessionInfo: i } = session;
    const tool = String(i.tool || 'claude').toLowerCase();
    try {
      if (typeof i.logPath === 'string' && isAbsolute(i.logPath)) add('logs', dirname(i.logPath), i.executionUuid);
      for (const entry of DOCKER_ISOLATION_TOOL_MOUNTS[tool] || []) {
        if (entry.role === 'sessions' && !i.privateCodex) add('history', toolMountSource(entry, tool, env, paths.home), i.executionUuid);
      }
      if (tool === 'codex') {
        const { sqlite, audit } = projection(session, paths.home, env);
        add('database', sqlite.source, i.executionUuid);
        add('audit', audit.source, i.executionUuid);
      }
      const data = toolDataMount({ tool, homeDir: paths.home, env });
      if (data && !i.useRouter && !hasUseRouterFlag(i.args || [])) add('data', data.source, i.executionUuid);
    } catch {
      gaps.add('mounts');
    }
  }
  const entries = [...roots.values()];
  const measured = await filesystems([...roots.keys()], inspect);
  for (const gap of measured.gaps) {
    const [key, missing] = gap.split('.');
    for (const role of entries[key].roles) gaps.add(role + (missing ? '.' + missing : ''));
  }
  for (const volume of measured.volumes) {
    const sources = volume.roles.map(key => entries[key]);
    volume.roles = [...new Set(sources.flatMap(item => [...item.roles]))];
    if (!sources.some(item => item.global)) volume.writers = new Set(sources.flatMap(item => [...item.writers]));
  }
  return { volumes: measured.volumes, gaps: [...gaps] };
}

// Skip an incomplete total rather than manufacturing a spike when directory
// enumeration order changes. Only enter the fixed Codex audit layout.
async function privateFiles(dir, audit) {
  const paths = [];
  let budget = 64;
  async function scan(path, depth) {
    if ((await realpath(path)) !== path) throw new Error('Linked storage');
    for await (const entry of await opendir(path)) {
      if (--budget < 0) throw new Error('Incomplete storage sample');
      const target = join(path, entry.name);
      if (!audit) {
        if (entry.isFile() && /\.sqlite(?:-(wal|journal|shm))?$/.test(entry.name)) paths.push(target);
      } else if (depth === 0 && entry.isDirectory() && /^run-[\w-]+$/.test(entry.name)) await scan(target, 1);
      else if (depth === 1 && entry.isDirectory() && ['log', 'artifacts', 'generated_images'].includes(entry.name)) await scan(target, 2);
      else if (entry.isFile() && (depth === 2 || (depth === 1 && ['history.jsonl', 'session_index.jsonl'].includes(entry.name)))) paths.push(target);
    }
  }
  await scan(dir, 0);
  return paths;
}

// Count allocated blocks in private, non-layer files. Keep shared inodes
// in the host slope only. Do not recurse through a checkout or a cache.
export async function taskFiles(sessions, home = homedir(), env = process.env) {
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
  for (const session of sessions) {
    const i = session.sessionInfo;
    const id = i.observedContainerId;
    if (!id || i.paused) continue;
    if (typeof i.logPath === 'string' && isAbsolute(i.logPath)) await record(i.logPath, id, 'logs');
    if (i.tool !== 'codex') continue;
    let storage;
    try {
      storage = projection(session, home, env);
    } catch {
      continue;
    }
    for (const [role, dir] of [
      ['database', storage.sqlite.source],
      ['audit', storage.audit.source],
    ]) {
      if (role === 'database' && env.HIVE_MIND_CODEX_SQLITE_MODE === 'shared') continue;
      try {
        for (const file of await privateFiles(dir, role === 'audit')) await record(file, id, role);
      } catch {
        // A fork or run may be retired concurrently. Keep its growth unknown.
      }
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

export function diskActivity(row, layer, files, rows = [row]) {
  // The physical service describes named roles, while the bot can match
  // its own filesystems directly by device. Never add VM and host totals.
  const remote = row.id.startsWith('host-');
  const roles = row.roles || [];
  const peers = rows.filter(item => item.kind !== 'memory' && item.id.startsWith('host-') === remote);
  const primary = ['image', 'docker', 'root', 'system'].find(role => peers.some(item => item.roles?.includes(role)));
  const useLayer = primary ? roles.includes(primary) : peers.length === 1 && !roles.length;
  const sources = useLayer ? [layer] : [];
  for (const file of files) if (remote ? roles.includes(file.role) : row.id.endsWith('-' + file.dev)) sources.push(file);
  const sum = key => {
    const known = sources.map(item => item[key]).filter(Number.isFinite);
    if (known.length) return known.reduce((total, value) => total + value, 0);
  };
  return { rate: sum('rate'), peak: sum('peak') };
}
