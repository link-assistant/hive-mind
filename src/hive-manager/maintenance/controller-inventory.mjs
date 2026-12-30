import { readFile, readdir, stat } from 'node:fs/promises';
import { join, delimiter } from 'node:path';
import { getDockerIsolationImage } from '../../lib/cli/hive/mind-image.mjs';

const read = async root => JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const identity = async path => {
  const file = await stat(path, { bigint: true }).catch(() => null);
  if (file?.isFile() && file.mode & 0o111n) return file.dev + '/' + file.ino;
};

// Never inspect argv, environment, cwd or process titles for task content.
// A process name alone does not prove that today's PATH binary is running.
export async function runningTools(tools, { proc = '/proc', path = process.env.PATH } = {}) {
  const installed = new Map();
  for (const name of Object.keys(tools)) {
    for (const dir of path.split(delimiter)) {
      const id = await identity(join(dir, name));
      if (id) {
        installed.set(id, name);
        break;
      }
    }
  }
  const processes = {},
    pids = {},
    runningVersions = {};
  const entries = await readdir(proc).catch(() => null);
  for (const pid of entries || []) {
    if (!/^\d+$/.test(pid)) continue;
    const match = installed.get(await identity(join(proc, pid, 'exe')));
    const comm = match || (await readFile(join(proc, pid, 'comm'), 'utf8').catch(() => '')).trim();
    const key = Object.hasOwn(tools, comm) ? comm : 'other';
    processes[key] = (processes[key] || 0) + 1;
    if (key !== 'other') {
      (pids[key] ||= []).push(Number(pid));
      runningVersions[pid] = match ? tools[key] : 'unknown';
    }
  }
  return { processes, pids, runningVersions, processCoverage: entries ? 'visible processes' : 'unavailable' };
}

export async function releaseInventory(root, base, desired, env = process.env) {
  const selected = await read(root);
  const original = await read(base);
  const deps = {};
  for (const name of Object.keys(selected.dependencies || {})) {
    for (const path of [join(root, 'node_modules', name), join(root, '../..', name)]) {
      deps[name] = 'unknown';
      try {
        const meta = await read(path);
        if (meta?.name === name && typeof meta.version === 'string' && meta.version) deps[name] = meta.version;
      } catch (error) {
        // Only absence permits hoisted lookup. An unreadable or corrupt
        // local manifest can shadow an otherwise valid parent package.
        if (error.code === 'ENOENT') continue;
      }
      break;
    }
  }
  const image = getDockerIsolationImage({ env });
  const pinned = /^(?:konard\/hive-mind(?:-dind)?):(\d+\.\d+\.\d+)$/.exec(image);
  return {
    releases: { installed: selected.version, desired: desired || selected.version, supervisor: original.version, managerClient: original.version, stagedManager: selected.bin?.['hive-manager'] ? selected.version : 'unavailable', nodeRuntime: process.versions.node },
    deps,
    requiredDependencies: selected.dependencies || {},
    workers: { retained: 'Keep existing installations and workspaces for resume', newControllerChildren: selected.version, newDockerImageTag: pinned?.[1] || 'custom or mutable', dockerRuntime: 'Verify worker version at launch' },
    activation: {
      controllerRestart: ['Telegram', 'controller CLIs', 'private dependencies', 'selected private gh- helpers'],
      drainAndReplace: ['supervisor', 'global manager', 'agent CLIs', 'worker images', 'runtime', 'global helpers', 'sidecars'],
      selection: { controller: 'exact release', helpers: 'registered private gh- packages at exact versions' },
      retainedWorkers: 'Keep launcher, runtime, image and working tree through resume',
      replacement: 'Pause intake, drain queue and retries, preserve state and image, replace root, verify before resuming',
      versionSources: { managerClient: 'base package in root', stagedManager: 'selected package only', nodeRuntime: 'supervisor process', runningVersions: 'executable device and inode match', otherProcesses: 'unknown', remoteClient: 'unknown' },
    },
  };
}
