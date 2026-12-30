import { confirmedExecOutput } from '../runtime/exec-receipt.mjs';
import { DEFAULT_PROTECTED_NAMES, SYSTEM_PROTECTED_PATTERNS } from '../cli/cleanup/index.mjs';
import { workspaceRemovalBlocker, sameEntry, verifyRemoval } from '../workspace/removal.mjs';
/**
 * Disk-space guard for solver workspaces (issue #2160).
 *
 * Reported symptom: `hive … --all-issues` finished with `❌ 4 task(s) failed (completed: 6)` even
 * though nothing was wrong with those 4 issues. The run log shows why:
 *
 *   - the target repository was public, so solve's auto-cleanup default resolved to OFF and every
 *     `/tmp/gh-issue-solver-*` workspace (~10 GB each) was kept;
 *   - hive checked free disk space exactly once, at startup (73.2 GB free), and kept dequeuing;
 *   - after 6 completed tasks only 9.8 GB were left, so each remaining task tripped solve's
 *     pre-flight check (`❌ Insufficient disk space: 10047MB available, 10240MB required`), exited
 *     after ~12s, posted a "Solution Draft Failed" comment and was counted as a *task* failure.
 *
 * An exhausted disk is an environment condition: the task is still perfectly solvable once space is
 * available. This module lets the orchestrator (a) reclaim workspaces nobody is using any more,
 * (b) wait for in-flight work to release space, and (c) report the condition as a deferral instead
 * of a task failure.
 *
 * Everything that touches the outside world (df, readdir, rm, clock, sleep) is injectable so the
 * behaviour can be tested without a full disk.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2160
 */

import { interruptibleDelay } from '../runtime/interruptible-sleep.mjs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { DEFAULT_AGENT_SNAPSHOT_MIN_IDLE_MS, getAgentDataHome, reclaimAgentSnapshotStores } from '../agents/snapshot-store.mjs';
import { collectDockerImageReclaimPlan, normalizeDockerImageReclaimMode, reclaimDockerImages } from '../docker/image-reclaim.mjs';

const execFileAsync = promisify(execFile);

/**
 * Exit code a solver uses when it refuses to start because the host is out of disk space.
 * 75 is EX_TEMPFAIL ("temporary failure, the user is invited to retry") from sysexits.h — the
 * closest standard meaning to "nothing is wrong with the request, retry later".
 */
export const EXIT_CODE_INSUFFICIENT_DISK_SPACE = 75;

/** Prefix of the temporary directories solve clones repositories into. */
export const SOLVER_WORKSPACE_PREFIX = 'gh-issue-solver-';

export const DEFAULT_TMP_ROOT = '/tmp';

/** A workspace whose contents changed this recently is never reclaimed. */
export const DEFAULT_MIN_IDLE_MS = 5 * 60 * 1000;

const defaultSleep = interruptibleDelay;

const defaultRemove = async targetPath => fsPromises.rm(targetPath, { recursive: true, force: true });

/**
 * Free space in MB on the filesystem holding `targetPath`, or null when it cannot be determined.
 * `df -Pk` is POSIX-portable output (single line per filesystem, 1K blocks).
 */
export const getFreeDiskSpaceMB = async (targetPath = DEFAULT_TMP_ROOT, { exec = execFileAsync } = {}) => {
  try {
    const result = await exec('df', ['-Pk', targetPath]);
    if (!confirmedExecOutput(result)) return null;
    const lines = result.stdout.trim().split('\n');
    if (lines.length !== 2) return null;
    const match = lines[1].match(/\s(\d+)\s+(\d+)\s+(-?\d+)\s+\d+%\s+\S/);
    if (!match) return null;
    const [total, used, availableKB] = match.slice(1).map(Number);
    if (![total, used, availableKB].every(Number.isSafeInteger) || total <= 0 || used > total || availableKB > total) return null;
    return Math.floor(availableKB / 1024);
  } catch {
    return null;
  }
};

/** Every `/tmp/gh-issue-solver-*` directory, oldest modification first. */
export const listSolverWorkspaces = async ({ tmpRoot = DEFAULT_TMP_ROOT, fileSystem = fsPromises, onIncomplete } = {}) => {
  let entries;
  try {
    entries = await fileSystem.readdir(tmpRoot);
  } catch (error) {
    if (error.code !== 'ENOENT') onIncomplete?.();
    return [];
  }
  const workspaces = [];
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (!name || !name.startsWith(SOLVER_WORKSPACE_PREFIX)) continue;
    const workspacePath = path.join(tmpRoot, name);
    let stats;
    try {
      stats = await fileSystem.lstat(workspacePath);
    } catch (error) {
      if (error.code !== 'ENOENT') onIncomplete?.();
      continue;
    }
    if (typeof stats.isDirectory === 'function' && !stats.isDirectory()) continue;
    workspaces.push({ path: workspacePath, name, identity: stats, mtimeMs: Number(stats.mtimeMs) || 0 });
  }
  return workspaces.sort((a, b) => a.mtimeMs - b.mtimeMs);
};

/**
 * Workspaces that a live process has open or is currently sitting in. The AI tool runs with its workspace as
 * cwd, so /proc/<pid>/cwd is an authoritative "do not touch" signal on Linux. When /proc cannot be
 * read (macOS, restricted container) every workspace is reported as busy — refusing to guess is the
 * only safe answer, since deleting a live workspace would destroy real work.
 */
export const findBusySolverWorkspaces = async ({ workspaces = [], procRoot = '/proc', fileSystem = fsPromises, onIncomplete } = {}) => {
  if (!workspaces.length) return new Set();
  let pids;
  try {
    pids = (await fileSystem.readdir(procRoot)).map(entry => (typeof entry === 'string' ? entry : entry.name)).filter(name => /^\d+$/.test(name));
  } catch (error) {
    await onIncomplete?.(error);
    return new Set(workspaces.map(workspace => workspace.path));
  }
  const candidates = new Set(workspaces.map(item => item.path));
  const busy = new Set();
  const record = async link => {
    try {
      let target = String(await fileSystem.readlink(link));
      if (!path.isAbsolute(target)) return;
      while (target !== path.dirname(target)) {
        if (candidates.has(target)) busy.add(target);
        target = path.dirname(target);
      }
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
    }
  };
  for (const pid of pids) {
    try {
      await record(path.join(procRoot, pid, 'cwd'));
      const fdRoot = path.join(procRoot, pid, 'fd');
      for (const fd of await fileSystem.readdir(fdRoot)) await record(path.join(fdRoot, fd));
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) {
        await onIncomplete?.(error);
        return candidates;
      }
    }
  }
  return busy;
};

/**
 * Entries of the given temp roots that `--auto-cleanup` may delete.
 *
 * The old implementation ran `sudo rm -rf /tmp/* /var/tmp/*`, which also destroys the workspaces,
 * lock directories and log files of any *concurrent* hive/solve run on the same host — the run
 * doing the cleanup is rarely the only tenant of /tmp. This builds an explicit list instead and
 * leaves alone anything a live process is sitting in, anything the caller marked as protected, and
 * the run's own log file.
 *
 * @param {Object} [options]
 * @param {Array<string>} [options.roots=['/tmp','/var/tmp']] - Directories to clean
 * @param {Iterable<string>} [options.protectedPaths] - Paths that must survive
 * @returns {Promise<{remove: Array<string>, keep: Array<{path: string, reason: string}>, identities: Map, incomplete: string[]}>}
 */
export const listCleanableTempEntries = async ({ roots = ['/tmp', '/var/tmp'], protectedPaths = new Set(), fileSystem = fsPromises, procRoot = '/proc' } = {}) => {
  const protectedSet = new Set(Array.from(protectedPaths).filter(Boolean).map(String));
  const remove = [];
  const keep = [];
  const candidates = [];
  const identities = new Map();
  const incomplete = [];
  for (const root of roots) {
    let entries;
    try {
      entries = await fileSystem.readdir(root);
    } catch (error) {
      if (error.code !== 'ENOENT') incomplete.push(root);
      continue;
    }
    for (const entry of entries) {
      const name = typeof entry === 'string' ? entry : entry.name;
      if (!name || name === '.' || name === '..') continue;
      candidates.push({ path: path.join(root, name), name, mtimeMs: 0 });
    }
  }
  const busy = await findBusySolverWorkspaces({ workspaces: candidates, procRoot, fileSystem, onIncomplete: () => incomplete.push(procRoot) });
  for (const candidate of candidates) {
    const isProtected = DEFAULT_PROTECTED_NAMES.includes(candidate.name) || SYSTEM_PROTECTED_PATTERNS.some(pattern => pattern.test(candidate.name)) || protectedSet.has(candidate.path) || Array.from(protectedSet).some(protectedPath => protectedPath.startsWith(`${candidate.path}/`));
    if (isProtected) {
      keep.push({ path: candidate.path, reason: 'protected' });
      continue;
    }
    if (busy.has(candidate.path)) {
      keep.push({ path: candidate.path, reason: 'process_cwd' });
      continue;
    }
    const stat = await fileSystem.lstat(candidate.path).catch(() => null);
    if (!stat || (await workspaceRemovalBlocker(candidate.path, { fileSystem }))) {
      keep.push({ path: candidate.path, reason: 'workspace_preservation' });
      continue;
    }
    identities.set(candidate.path, stat);
    remove.push(candidate.path);
  }
  return { remove, keep, identities, incomplete };
};

// Recheck the preview before invoking rm. A nonzero exit can still have
// removed some entries. Never replay that batch or assume success from the
// command alone. Only an absence check can confirm each individual effect.
export async function removeCleanableTempEntries({ remove, identities }, { fileSystem = fsPromises, procRoot = '/proc', run = execFileAsync } = {}) {
  const selected = [];
  const skipped = [];
  const failed = [];
  const removed = [];
  const busy = await findBusySolverWorkspaces({ workspaces: remove.map(target => ({ path: target })), procRoot, fileSystem });
  for (const target of remove) {
    try {
      if (busy.has(target) || !path.isAbsolute(target) || path.dirname(target) === target || (await workspaceRemovalBlocker(target, { fileSystem })) || !sameEntry(identities.get(target), await fileSystem.lstat(target))) skipped.push(target);
      else selected.push(target);
    } catch {
      skipped.push(target);
    }
  }
  let commandFailed = false;
  if (selected.length) {
    try {
      const result = await run('sudo', ['rm', '-rf', '--', ...selected], { maxBuffer: 256 * 1024 });
      commandFailed = !confirmedExecOutput(result);
    } catch {
      commandFailed = true;
    }
    for (const target of selected) {
      try {
        await verifyRemoval(target, fileSystem);
        removed.push(target);
      } catch {
        failed.push(target);
      }
    }
  }
  return { removed, skipped, failed, commandFailed };
}

/** Workspace paths mentioned in a line of solver output, used to protect in-flight workspaces. */
export const extractSolverWorkspacePaths = (text, { tmpRoot = DEFAULT_TMP_ROOT } = {}) => {
  if (!text) return [];
  const pattern = new RegExp(`${tmpRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/${SOLVER_WORKSPACE_PREFIX}[A-Za-z0-9_-]+`, 'g');
  return Array.from(new Set(String(text).match(pattern) || []));
};

/**
 * Remove idle solver workspaces, oldest first, until `requiredMB` is free.
 * A workspace is skipped when it is in flight, is some process's cwd, or was modified recently.
 */
export const reclaimSolverWorkspaces = async ({ requiredMB = 0, tmpRoot = DEFAULT_TMP_ROOT, protectedPaths = new Set(), minIdleMs = DEFAULT_MIN_IDLE_MS, now = Date.now, log = async () => {}, fileSystem = fsPromises, procRoot = '/proc', getFreeMB = getFreeDiskSpaceMB, remove = defaultRemove } = {}) => {
  const removed = [];
  const skipped = [];
  let freeMB = await getFreeMB(tmpRoot);
  const workspaces = await listSolverWorkspaces({ tmpRoot, fileSystem });
  if (!workspaces.length) return { removed, skipped, freeMB };
  const busy = await findBusySolverWorkspaces({ workspaces, procRoot, fileSystem });
  const currentTime = now();
  for (const workspace of workspaces) {
    if (!Number.isFinite(freeMB) || freeMB >= requiredMB) break;
    if (protectedPaths.has(workspace.path)) {
      skipped.push({ path: workspace.path, reason: 'in_flight' });
      continue;
    }
    if (busy.has(workspace.path)) {
      skipped.push({ path: workspace.path, reason: 'process_cwd' });
      continue;
    }
    if (currentTime - workspace.mtimeMs < minIdleMs) {
      skipped.push({ path: workspace.path, reason: 'recently_modified' });
      continue;
    }
    const reason = await workspaceRemovalBlocker(workspace.path, { fileSystem });
    if (reason) {
      skipped.push({ path: workspace.path, reason: 'workspace_preservation', detail: reason });
      await log(`   📁 Keeping ${workspace.path} (${reason})`, { level: 'warning' });
      continue;
    }
    try {
      if (!sameEntry(workspace.identity, await fileSystem.lstat(workspace.path))) throw new Error('Workspace changed since inventory');
      await remove(workspace.path);
      await verifyRemoval(workspace.path, fileSystem);
      removed.push(workspace.path);
      await log(`   🧹 Reclaimed idle solver workspace: ${workspace.path}`);
    } catch (error) {
      skipped.push({ path: workspace.path, reason: 'remove_failed', error });
      await log(`   ⚠️  Could not remove ${workspace.path}: ${error.message}`, { level: 'warning' });
      continue;
    }
    freeMB = await getFreeMB(tmpRoot);
  }
  return { removed, skipped, freeMB };
};

/**
 * Reclaim superseded and dangling docker images (issue #2187).
 *
 * Off unless the caller asks for it: this runs inside every worker's pre-flight
 * check, and touching the docker daemon is only appropriate when the run has
 * opted into cleanup. The plan itself never removes the newest tag of a
 * repository, `latest`, the pinned isolation tag, or anything a container
 * references, so a host always keeps a usable Hive Mind image.
 */
const reclaimSupersededImages = async ({ mode, exec, log }) => {
  if (normalizeDockerImageReclaimMode(mode, 'none') === 'none') return { removed: [], reclaimedBytes: 0 };
  try {
    const plan = await collectDockerImageReclaimPlan({ exec, mode });
    if (!plan) await log('   ⚠️  Docker image or container inventory unavailable. Skipped image cleanup.', { level: 'warning' });
    if (!plan || plan.remove.length === 0) return { removed: [], reclaimedBytes: 0 };
    await log(`   🐳 Reclaiming ${plan.remove.length} superseded docker image(s) before deferring work`);
    const result = await reclaimDockerImages({ plan, exec, log });
    for (const failure of result.failed) await log(`   ⚠️  ${failure.reference} — ${failure.error}`, { level: 'warning' });
    return { removed: result.removed.map(image => image.reference), reclaimedBytes: result.reclaimedBytes };
  } catch (error) {
    await log(`   ⚠️  Could not reclaim docker images: ${error.message}`, { level: 'warning' });
    return { removed: [], reclaimedBytes: 0 };
  }
};

/**
 * The reclaimable-space report, imported lazily so the disk guard (used by
 * every worker) does not pull docker and toolchain scanning into its module
 * graph until a run is actually short on space.
 */
const defaultCollectReclaimableSpace = async options => {
  const { collectReclaimableSpace } = await import('./reclaimable-space.mjs');
  return collectReclaimableSpace(options);
};

/** Never let the diagnostic break the decision it is only annotating. */
const measureReclaimableSpace = async ({ collectReclaimable, ...options }) => {
  if (!collectReclaimable) return null;
  try {
    return await collectReclaimable(options);
  } catch {
    return null;
  }
};

/**
 * Make sure `requiredMB` is free before a worker starts a task.
 *
 * Returns `{ ok: true }` when there is (or there now is) enough space, and
 * `{ ok: false, reason: 'insufficient_disk_space' }` when the caller should defer the task instead
 * of spawning a solver that would die in its pre-flight check.
 *
 * An unreadable `df` never blocks work: the guard is an optimisation over solve's own pre-flight
 * check, not a replacement for it.
 *
 * Issue #2186 added a second source of reclaimable space: orphaned
 * `@link-assistant/agent` snapshot stores in the home directory, which no `/tmp`-scoped check
 * could see. Pass `agentDataHome: null` to opt out.
 */
export const ensureDiskSpaceForWorker = async ({ requiredMB = 10240, tmpRoot = DEFAULT_TMP_ROOT, protectedPaths = new Set(), minIdleMs = DEFAULT_MIN_IDLE_MS, maxWaitMs = 0, pollIntervalMs = 30000, log = async () => {}, now = Date.now, sleep = defaultSleep, getFreeMB = getFreeDiskSpaceMB, fileSystem = fsPromises, procRoot = '/proc', remove = defaultRemove, agentDataHome = getAgentDataHome(), agentSnapshotMinIdleMs = DEFAULT_AGENT_SNAPSHOT_MIN_IDLE_MS, collectReclaimable = defaultCollectReclaimableSpace, dockerImageReclaimMode = 'none', exec = execFileAsync } = {}) => {
  const startedAt = now();
  const reclaimed = [];
  const reclaimedImages = [];
  let triedImages = false;
  let freeMB = await getFreeMB(tmpRoot);
  if (freeMB === null) {
    await log('   💾 Could not determine free disk space — continuing and letting the solver pre-flight check decide', { verbose: true });
    return { ok: true, freeMB: null, reason: 'unknown_free_space', reclaimed, waitedMs: 0 };
  }
  if (freeMB >= requiredMB) {
    await log(`   💾 Disk space before starting work: ${freeMB}MB free (${requiredMB}MB required)`, { verbose: true });
    return { ok: true, freeMB, reason: 'sufficient', reclaimed, waitedMs: 0 };
  }
  await log(`   💾 Low disk space: ${freeMB}MB free, ${requiredMB}MB required — reclaiming idle solver workspaces before starting work`, { level: 'warning' });
  for (;;) {
    // Issue #2186: orphaned agent snapshot stores are pure garbage — their
    // worktree is gone, so nothing can be restored from them — while a solver
    // workspace may still be wanted for debugging. Reclaim them first, and note
    // that they live in the home directory, which every check here used to be
    // blind to.
    if (agentDataHome) {
      const agentResult = await reclaimAgentSnapshotStores({ dataHome: agentDataHome, minIdleMs: agentSnapshotMinIdleMs, stopWhenFreeMB: requiredMB, getFreeMB: () => getFreeMB(tmpRoot), now, log, fileSystem, remove });
      reclaimed.push(...agentResult.removed);
      if (agentResult.freeMB !== null && agentResult.freeMB !== undefined) freeMB = agentResult.freeMB;
      if (freeMB >= requiredMB) {
        await log(`   ✅ Disk space recovered: ${freeMB}MB free after reclaiming ${agentResult.removed.length} orphaned agent snapshot store(s)`);
        return { ok: true, freeMB, reason: 'reclaimed', reclaimed, waitedMs: now() - startedAt };
      }
    }
    const result = await reclaimSolverWorkspaces({ requiredMB, tmpRoot, protectedPaths, minIdleMs, now, log, fileSystem, procRoot, getFreeMB, remove });
    reclaimed.push(...result.removed);
    if (result.freeMB !== null && result.freeMB !== undefined) freeMB = result.freeMB;
    if (freeMB >= requiredMB) {
      await log(`   ✅ Disk space recovered: ${freeMB}MB free after reclaiming ${result.removed.length} workspace(s)`);
      return { ok: true, freeMB, reason: 'reclaimed', reclaimed, waitedMs: now() - startedAt };
    }
    // Issue #2187: images superseded by a rebuild are dead weight no in-flight
    // task can release, so reclaim them here rather than deferring work while
    // gigabytes of replaced tags sit on the disk. Once per call: a second pass
    // would find the same plan already applied.
    if (!triedImages) {
      triedImages = true;
      const imageResult = await reclaimSupersededImages({ mode: dockerImageReclaimMode, exec, log });
      if (imageResult.removed.length > 0) {
        reclaimedImages.push(...imageResult.removed);
        const afterImages = await getFreeMB(tmpRoot);
        if (afterImages !== null && afterImages !== undefined) freeMB = afterImages;
        if (freeMB >= requiredMB) {
          await log(`   ✅ Disk space recovered: ${freeMB}MB free after reclaiming ${imageResult.removed.length} superseded docker image(s)`);
          return { ok: true, freeMB, reason: 'reclaimed', reclaimed, reclaimedImages, waitedMs: now() - startedAt };
        }
      }
    }
    const elapsedMs = now() - startedAt;
    if (elapsedMs + pollIntervalMs > maxWaitMs) {
      // Issue #2187: everything reclaimable here has already been reclaimed, so
      // the caller is about to say "no in-flight work can release disk space".
      // Measure what is left elsewhere — docker, toolchains, stores this run may
      // not touch on its own — so the operator is told where the space is
      // instead of just that there is none.
      const reclaimable = await measureReclaimableSpace({ collectReclaimable, tmpRoot, protectedPaths, minIdleMs, agentDataHome, agentSnapshotMinIdleMs, now, fileSystem, procRoot });
      return { ok: false, freeMB, reason: 'insufficient_disk_space', reclaimed, reclaimedImages, waitedMs: elapsedMs, skipped: result.skipped, reclaimable };
    }
    await log(`   ⏳ Still ${freeMB}MB free of the ${requiredMB}MB required — waiting ${Math.round(pollIntervalMs / 1000)}s for in-flight work to release disk space`);
    await sleep(pollIntervalMs);
  }
};
