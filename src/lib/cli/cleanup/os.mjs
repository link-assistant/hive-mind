import { workspaceRemovalBlocker, sameEntry, verifyRemoval } from '../../workspace/removal.mjs';
import { workspaceGitEnvironment } from '../../../recovery/workspace.mjs';
import { findBusySolverWorkspaces } from '../../resources/disk-guard.mjs';
import { buildUrl } from '../../git-hosting/hosts.mjs';
/**
 * OS-interaction layer for the `hive-cleanup` command (issue #1848).
 *
 * Everything that touches the real filesystem, the process table (/proc),
 * isolation session state (`$ --status` from start-command), git metadata of a
 * clone, GitHub (`gh`) and system package caches lives here. The pure
 * classification logic lives in `lib/cli/cleanup/index.mjs` and is unit-tested without any
 * of this.
 *
 * Implemented with `node:` built-ins + `node:child_process` so it does not
 * depend on `use-m` / `command-stream` being reachable, except for the optional
 * `$ --status` session query which reuses lib/docker/isolation/index.mjs.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1848
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { extractTaskRefsFromCommand, isDockerIsolationSessionName, parseDockerContainerExitCode, parseRemoteUrl } from './index.mjs';
import { correlateProcesses, parseStartCommandLogMetadata, redactProcessText } from '../../runtime/process-debug.mjs';
import { buildSystemCleanupPlan, estimateSystemCleanupPlan, formatSystemCleanupEstimateLine, formatSystemCleanupTotalLine } from '../../resources/system-cleanup-estimates.mjs';
import { verifyStoppedLayer } from '../../sessions/monitor/docker-preservation.mjs';
import { removeStoppedContainer } from '../../docker/isolation/snapshot-proof.mjs';
import { evidencePending } from '../../github/logs/retention.mjs';
import { getProtectedTaskContainerNames } from '../../sessions/store.mjs';

import { execFileAsync, tryExecAsync } from './active-tasks.mjs';
export { listActiveTaskRefsFromProc, listLiveSessionIds, listActiveTaskRefsFromSessions, resolvePrHeadBranch, listSessionTasks, getActiveTasks } from './active-tasks.mjs';

/** The tmp root cleanup operates on (honours TMPDIR via os.tmpdir()). */
export function getTempRoot() {
  return os.tmpdir();
}

/**
 * List immediate children of the tmp root as candidate entries.
 *
 * @param {string} tempRoot
 * @returns {Array<{name: string, path: string, isDirectory: boolean}>}
 */
export function listTempEntries(tempRoot) {
  return fs.readdirSync(tempRoot).flatMap(name => {
    const full = path.join(tempRoot, name);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) return [];
    const { dev, ino, ctimeMs } = stat;
    return [{ name, path: full, isDirectory: stat.isDirectory(), identity: { dev, ino, ctimeMs } }];
  });
}

/**
 * Size of a path in bytes. Uses `du -sk` (fast, handles dirs) with a small
 * fs.statSync fallback for plain files.
 *
 * @param {string} targetPath
 * @returns {Promise<number|null>}
 */
export async function getPathSize(targetPath) {
  const out = await tryExecAsync('du', ['-sk', targetPath]);
  if (out) {
    const kb = parseInt(out.split(/\s+/)[0], 10);
    if (!Number.isNaN(kb)) return kb * 1024;
  }
  try {
    return fs.statSync(targetPath).size;
  } catch {
    return null;
  }
}

/**
 * Read the git branch, remotes and dirty state of a clone directory.
 *
 * @param {string} dir
 * @returns {Promise<{branch: string|null, remotes: Array<{owner, repo, url}>, dirty: boolean}|null>}
 */
export async function readFolderGitInfo(dir) {
  const git = (...args) => tryExecAsync('git', ['-C', dir, ...args], { env: workspaceGitEnvironment() });
  const isRepo = await git('rev-parse', '--is-inside-work-tree');
  if (isRepo !== 'true') return (await workspaceRemovalBlocker(dir)) ? { branch: null, remotes: [], dirty: true } : null;
  const branch = await git('branch', '--show-current');
  const remotesRaw = await git('remote', '-v');
  if (branch === null || remotesRaw === null) return { branch: branch || null, remotes: [], dirty: true };
  const remotes = [];
  const seen = new Set();
  for (const line of remotesRaw.split('\n')) {
    const m = line.match(/^\S+\s+(\S+)\s+\((?:fetch|push)\)/);
    if (!m) continue;
    const parsed = parseRemoteUrl(m[1]);
    if (parsed) {
      const key = `${parsed.provider || 'github'}/${parsed.owner}/${parsed.repo}`.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        remotes.push({ ...parsed, url: m[1] });
      }
    }
  }

  const dirty = Boolean(await workspaceRemovalBlocker(dir, { requireCheckout: true }));
  return { branch: branch || null, remotes, dirty };
}

// Use the same process evidence for preview and confirmation as the disk guard.
export function listProcessHeldPaths(tempRoot, entries = listTempEntries(tempRoot), onIncomplete) {
  return findBusySolverWorkspaces({ workspaces: entries, onIncomplete });
}

function parseProcStat(raw) {
  if (!raw) return null;
  const open = raw.indexOf('(');
  const close = raw.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const commandName = raw.slice(open + 1, close);
  const fields = raw
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  return {
    commandName,
    startTicks: Number(fields[19]) || null,
    state: fields[0] || null,
    ppid: Number(fields[1]) || 0,
    pgid: Number(fields[2]) || null,
    sid: Number(fields[3]) || null,
  };
}

function readProcText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function readProcLink(filePath) {
  try {
    return fs.readlinkSync(filePath);
  } catch {
    return null;
  }
}

function readProcArgv(pid) {
  const raw = readProcText(`/proc/${pid}/cmdline`);
  return raw ? raw.replace(/\0$/, '').split('\0') : [];
}

function readProcScreenSessionName(pid) {
  const raw = readProcText(`/proc/${pid}/environ`);
  if (!raw) return null;
  const sty = raw
    .split('\0')
    .find(line => line.startsWith('STY='))
    ?.slice(4)
    ?.trim();
  if (!sty) return null;
  return sty.replace(/^\d+\./, '') || sty;
}

/**
 * Snapshot Linux process records used by process diagnostics and orphan
 * cleanup. Returns an empty list when procfs is unavailable.
 *
 * @param {{includeMetadata?: boolean}} [options] Read command lines, paths, and screen names by default.
 * @returns {Array<{pid: number, ppid: number, pgid: number|null, sid: number|null, state: string|null, commandName: string|null, cmdline?: string, cwd?: string|null, exe?: string|null, screenSessionName?: string|null}>}
 */
export function listProcessRecords({ includeMetadata = true } = {}) {
  let pids;
  try {
    pids = fs.readdirSync('/proc').filter(name => /^\d+$/.test(name));
  } catch {
    return [];
  }

  const records = [];
  for (const pidText of pids) {
    const pid = Number(pidText);
    const stat = parseProcStat(readProcText(`/proc/${pid}/stat`));
    if (!stat) continue;
    const record = { pid, ...stat };
    if (includeMetadata) {
      record.argv = readProcArgv(pid);
      record.cmdline = record.argv.join(' ') || stat.commandName;
      record.cwd = readProcLink(`/proc/${pid}/cwd`);
      record.exe = readProcLink(`/proc/${pid}/exe`);
      record.screenSessionName = readProcScreenSessionName(pid);
    }
    records.push(record);
  }
  return records;
}

/**
 * Discover GNU screen sessions and their backing screen PIDs.
 *
 * @returns {Promise<Array<{screenPid: number, sessionName: string, displayName: string, attached: boolean, live: boolean}>>}
 */
export async function listScreenSessions() {
  const out = await tryExecAsync('screen', ['-ls']);
  if (!out) return [];
  const sessions = [];
  for (const line of out.split('\n')) {
    const match = line.match(/^\s*(\d+)\.([^\s]+)\s+\((Attached|Detached)\)/i);
    if (!match) continue;
    sessions.push({
      screenPid: Number(match[1]),
      sessionName: match[2],
      displayName: `${match[1]}.${match[2]}`,
      attached: match[3].toLowerCase() === 'attached',
      live: true,
    });
  }
  return sessions;
}

function splitDockerNames(value) {
  return String(value || '')
    .split(',')
    .map(name => name.trim().replace(/^\/+/, ''))
    .filter(Boolean);
}

/**
 * Parse `docker ps -a --format '{{json .}}'` output into docker-isolation task
 * containers. start-command names native Docker isolation containers after the
 * session UUID, so unrelated host containers are ignored.
 *
 * @param {string} output
 * @returns {Array<{id: string|null, name: string, image: string|null, state: string, status: string, exitCode: number|null, running: boolean}>}
 */
export function parseDockerPsJsonLines(output) {
  const containers = [];
  const seen = new Set();

  for (const line of String(output || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let data;
    try {
      data = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const state = String(data.State || data.state || '')
      .trim()
      .toLowerCase();
    const status = String(data.Status || data.status || '').trim();
    const exitCode = parseDockerContainerExitCode(status);
    const running = state === 'running' || state === 'paused' || /^Up\b/i.test(status);

    for (const name of splitDockerNames(data.Names || data.Name || data.names || data.name)) {
      if (!isDockerIsolationSessionName(name)) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      containers.push({
        id: data.ID || data.Id || data.id || null,
        name,
        image: data.Image || data.image || null,
        state,
        status,
        exitCode,
        running,
      });
    }
  }

  return containers;
}

/**
 * Enumerate Docker-isolation task containers from the local Docker daemon.
 * Returns an empty list when docker is unavailable.
 *
 * @returns {Array}
 */
export async function listDockerIsolationContainers() {
  let out;
  try {
    out = (await execFileAsync('docker', ['ps', '-a', '--no-trunc', '--format', '{{json .}}'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, maxBuffer: 64 * 1024 * 1024 })).stdout;
  } catch (error) {
    if (error.code === 'ENOENT') {
      console.warn('Docker CLI unavailable. Skipping container cleanup.');
      return [];
    }
    throw new Error('Cannot list Docker containers. Check Docker socket access or use hive-manager deploy cleanup. ' + String(error.stderr || error.message).trim(), { cause: error });
  }
  if (!out) return [];
  const protectedNames = await getProtectedTaskContainerNames();
  return parseDockerPsJsonLines(out).map(container => ({ ...container, retainForResume: protectedNames.has(container.name) }));
}

function listStartCommandLogFiles(logRoot, maxFiles) {
  const files = [];
  const stack = [logRoot];
  while (stack.length > 0) {
    const current = stack.pop();
    let stat;
    try {
      stat = fs.statSync(current);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      let entries;
      try {
        entries = fs.readdirSync(current);
      } catch {
        continue;
      }
      for (const entry of entries) stack.push(path.join(current, entry));
    } else if (stat.isFile() && current.endsWith('.log')) {
      files.push({ path: current, mtimeMs: stat.mtimeMs });
    }
  }
  return files
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxFiles)
    .map(file => file.path);
}

function readFilePrefix(filePath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function mergeSession(map, session) {
  if (!session) return;
  const key = session.sessionId || session.uuid || session.sessionName || session.screenSessionName || session.logPath;
  if (!key) return;
  const existing = map.get(key) || {};
  const mergedProcessIds = { ...(existing.processIds || {}), ...(session.processIds || {}) };
  map.set(key, {
    ...existing,
    ...session,
    processIds: mergedProcessIds,
    sessionId: session.sessionId || existing.sessionId || session.uuid || existing.uuid || null,
    uuid: session.uuid || existing.uuid || session.sessionId || existing.sessionId || null,
    sessionName: session.sessionName || existing.sessionName || session.screenSessionName || existing.screenSessionName || null,
    screenSessionName: session.screenSessionName || existing.screenSessionName || session.sessionName || existing.sessionName || null,
    live: session.live === true || existing.live === true,
    command: session.command || existing.command || null,
    taskUrl: session.taskUrl || existing.taskUrl || null,
    workspace: session.workspace || existing.workspace || session.workingDirectory || existing.workingDirectory || null,
    logPath: session.logPath || existing.logPath || null,
    tool: session.tool || existing.tool || null,
    status: session.status || existing.status || null,
  });
}

/**
 * Collect start-command session/task metadata from logs, live screen sessions,
 * and optional `$ --status` lookups.
 *
 * @param {Object} [options]
 * @param {string} [options.logRoot='/tmp/start-command/logs']
 * @param {number} [options.maxLogFiles=500]
 * @param {number} [options.maxLogBytes=262144]
 * @param {number} [options.maxStatusQueries=200]
 * @param {boolean} [options.useSessions=true]
 * @returns {Promise<Array>}
 */
export async function collectProcessDebugSessions(options = {}) {
  const { logRoot = '/tmp/start-command/logs', maxLogFiles = 500, maxLogBytes = 256 * 1024, maxStatusQueries = 200, useSessions = true } = options;

  const sessions = new Map();

  for (const logPath of listStartCommandLogFiles(logRoot, maxLogFiles)) {
    const metadata = parseStartCommandLogMetadata({
      logPath,
      text: readFilePrefix(logPath, maxLogBytes),
    });
    mergeSession(sessions, metadata);
  }

  for (const screenSession of await listScreenSessions()) {
    mergeSession(sessions, {
      sessionId: screenSession.sessionName,
      sessionName: screenSession.sessionName,
      screenSessionName: screenSession.sessionName,
      processIds: { screenPid: screenSession.screenPid },
      live: true,
    });
  }

  if (!useSessions || sessions.size === 0) return [...sessions.values()];

  let querySessionStatus;
  try {
    ({ querySessionStatus } = await import('../../docker/isolation/index.mjs'));
  } catch {
    return [...sessions.values()];
  }

  const queryCandidates = [...sessions.values()].sort((a, b) => (b.live === true) - (a.live === true)).slice(0, maxStatusQueries);

  for (const session of queryCandidates) {
    const id = session.sessionId || session.uuid || session.sessionName;
    if (!id) continue;
    let status;
    try {
      status = await querySessionStatus(id);
    } catch {
      continue;
    }
    if (!status?.exists) continue;
    mergeSession(sessions, {
      sessionId: status.uuid || id,
      uuid: status.uuid || id,
      status: status.status || session.status || null,
      command: status.command ? redactProcessText(status.command) : session.command || null,
      taskUrl: status.command ? extractTaskRefsFromCommand(status.command).map(buildUrl)[0] : session.taskUrl || null,
      workspace: status.workingDirectory || session.workspace || null,
      workingDirectory: status.workingDirectory || null,
      logPath: status.logPath || session.logPath || null,
      sessionName: status.sessionName || session.sessionName || id,
      screenSessionName: status.sessionName || session.screenSessionName || session.sessionName || id,
      processIds: status.processIds || {},
      live: session.live === true || status.status === 'executing' || status.status === 'running',
    });
  }

  return [...sessions.values()];
}

/**
 * Build a redacted process debug report from the real OS state.
 *
 * @param {Object} [options]
 * @returns {Promise<{items: Array, orphans: Array, sessions: Array}>}
 */
export async function collectProcessDebugReport(options = {}) {
  const processes = listProcessRecords();
  const sessions = await collectProcessDebugSessions(options);
  const report = correlateProcesses({ processes, sessions, currentPid: process.pid, targetPids: options.targetPids || [] });
  return {
    ...report,
    processCount: processes.length,
    sessionCount: sessions.length,
  };
}

function buildChildrenMap(processes) {
  const children = new Map();
  for (const record of processes || []) {
    if (!record?.pid || !record?.ppid) continue;
    if (!children.has(record.ppid)) children.set(record.ppid, []);
    children.get(record.ppid).push(record.pid);
  }
  return children;
}

function collectProcessTree(rootPid, children) {
  const seen = new Set();
  const ordered = [];
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    ordered.push(pid);
    for (const child of children.get(pid) || []) stack.push(child);
  }
  ordered.reverse();
  return ordered;
}

/**
 * Send a signal to a process tree, children first.
 *
 * @param {number} rootPid
 * @param {Array} processes
 * @param {{signal?: string, currentPid?: number}} [options]
 * @returns {Array<{pid: number, signal: string, ok: boolean, error?: string}>}
 */
export function signalProcessTree(rootPid, processes, options = {}) {
  const signal = options.signal || 'SIGTERM';
  const currentPid = options.currentPid || process.pid;
  const children = buildChildrenMap(processes);
  const targets = collectProcessTree(Number(rootPid), children).filter(pid => pid !== currentPid && pid > 1);
  const results = [];
  const byPid = new Map(processes.map(record => [record.pid, record]));
  const readStat = options.readStat || (pid => parseProcStat(readProcText('/proc/' + pid + '/stat')));
  // Refuse the entire tree if the root has changed since discovery.
  if (!Number.isSafeInteger(rootPid) || rootPid <= 1 || rootPid === currentPid || !sameProcess(byPid.get(rootPid), readStat(rootPid))) {
    return [{ pid: rootPid, signal, ok: false, error: 'Root identity changed or unavailable' }];
  }
  for (const pid of targets) {
    try {
      if (!sameProcess(byPid.get(pid), readStat(pid))) throw new Error('Process identity changed or unavailable');
      process.kill(pid, signal);
      results.push({ pid, signal, ok: true });
    } catch (error) {
      results.push({ pid, signal, ok: false, error: error.message });
    }
  }
  return results;
}

/**
 * Signal every orphaned agent tree from a previously collected report.
 *
 * @param {{orphans?: Array}} report
 * @param {Object} [options]
 * @returns {Array<{rootPid: number, results: Array}>}
 */
export function signalOrphanedAgentTrees(report, options = {}) {
  const processes = (options.snapshot || listProcessRecords)();
  return (report.orphans || []).map(orphan => {
    const root = processes.find(row => row.pid === orphan.pid);
    const verified = sameProcess(orphan, root) && typeof root.cwd === 'string' && path.isAbsolute(root.cwd) && path.normalize(root.cwd) === orphan.cwd && Boolean(root.exe) && root.exe === orphan.exe && typeof root.cmdline === 'string' && redactProcessText(root.cmdline.replace(/\s+/g, ' ').trim()) === orphan.cmdline;
    const results = verified ? signalProcessTree(orphan.pid, processes, options) : [{ pid: orphan.pid, signal: options.signal || 'SIGTERM', ok: false, error: 'Orphan identity changed or unavailable' }];
    return { rootPid: orphan.pid, results };
  });
}

function sameProcess(before, after) {
  return Number.isSafeInteger(before?.startTicks) && before.startTicks > 0 && before.startTicks === after?.startTicks && Number.isSafeInteger(before.ppid) && before.ppid === after.ppid && Boolean(before.commandName) && before.commandName === after.commandName;
}

/**
 * Permanently remove a path (recursive, force). Returns true on success.
 *
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
export async function removePath(targetPath, { keepDirty = true, requireCheckout = false, expected } = {}) {
  try {
    const initial = await fs.promises.lstat(targetPath);
    if (expected && !sameEntry(expected, initial)) return false;
    if (requireCheckout && !initial.isDirectory()) return false;
    if (initial.isDirectory() && (await evidencePending(targetPath))) return false;
    if (initial.isDirectory() && (await workspaceRemovalBlocker(targetPath, { requireCheckout, keepDirty }))) return false;
    const current = await fs.promises.lstat(targetPath);
    if (!sameEntry(initial, current)) return false;
    await fs.promises.rm(targetPath, { recursive: true, force: true });
    await verifyRemoval(targetPath);
    return true;
  } catch {
    return false;
  }
}

// The preview identifies the container. Immediately before removal require
// a stopped, unchanged layer and a matching execution on both inspections.
export async function removeDockerContainer(item, { run = execFileAsync, protectedNames = getProtectedTaskContainerNames } = {}) {
  const { name, id, exitCode, state, reason, session } = item || {};
  if (!isDockerIsolationSessionName(name) || state !== 'exited' || item.running || item.retainForResume) return false;
  if (reason !== 'finished-container' && !(reason === 'successful-container' && exitCode === 0)) return false;
  try {
    if ((await protectedNames()).has(name)) return false;
    const proof = await verifyStoppedLayer({ id, name, uuid: session?.sessionId || name, exitCode, run });
    if (!proof || (await protectedNames()).has(name)) return false;
    return await removeStoppedContainer(proof.id, run);
  } catch {
    return false;
  }
}

/**
 * System / Ubuntu cleanup actions. Each is opt-in. In dry-run mode the commands
 * are estimated and described, never executed.
 *
 * @param {Object} options
 * @param {boolean} [options.apt] - apt-get clean / autoclean / autoremove
 * @param {boolean} [options.journal] - journalctl --vacuum-time
 * @param {boolean} [options.docker] - docker system prune
 * @param {boolean} [options.npm] - npm cache clean --force
 * @param {string} [options.journalVacuumTime='2weeks']
 * @param {boolean} [options.dryRun]
 * @param {boolean} [options.useSudo] - prefix package commands with sudo
 * @param {(msg: string) => void|Promise<void>} [options.logFn]
 * @returns {Promise<Array<{command: string, executed: boolean, ok: boolean|null, estimatedBytes?: number|null}>>}
 */
export async function runSystemCleanup(options = {}) {
  const { apt = false, journal = false, docker = false, npm = false, journalVacuumTime = '2weeks', dryRun = false, useSudo = false, logFn = () => {}, execFn = tryExecAsync } = options;
  const protectedNames = docker ? await getProtectedTaskContainerNames() : new Set();
  const containerNames = docker && (!dryRun || protectedNames.size) ? await execFn('docker', ['ps', '-a', '--format', '{{.Names}}']) : '';
  let protectedContainer = containerNames == null;
  for (const name of containerNames?.split('\n') ?? []) {
    if (protectedNames.has(name) || isDockerIsolationSessionName(name.replace(/(?:-resume-\d+)+$/u, ''))) {
      protectedContainer = true;
      break;
    }
  }
  if (protectedContainer) await logFn('   Docker system prune skipped to preserve retained task files.');
  const plan = buildSystemCleanupPlan({ apt, journal, docker: docker && !protectedContainer, npm, journalVacuumTime, useSudo });
  const results = [];

  if (dryRun) {
    const estimates = await estimateSystemCleanupPlan(plan, {
      execFn,
      journalFiles: options.journalFiles,
      now: options.now || new Date(),
    });
    for (const estimate of estimates) {
      await logFn(formatSystemCleanupEstimateLine(estimate));
      results.push({
        command: estimate.command,
        executed: false,
        ok: null,
        estimatedBytes: estimate.estimatedBytes,
        detail: estimate.detail,
      });
    }
    await logFn(formatSystemCleanupTotalLine(estimates));
    return results;
  }

  for (const item of plan) {
    const display = item.argv.join(' ');
    await logFn(`   running: ${display}`);
    const out = await execFn(item.argv[0], item.argv.slice(1), { timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] });
    const ok = out !== null;
    await logFn(ok ? `   ✓ ${display}` : `   ✗ ${display} (failed or unavailable)`);
    results.push({ command: display, executed: true, ok });
  }
  return results;
}
