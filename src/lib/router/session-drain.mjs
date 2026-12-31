/**
 * Draining a finished task's agent session data into the audit archive
 * (issue #2164, R7).
 *
 * A routed task never receives `~/.claude` or `~/.codex` from the host, so the
 * session transcripts the agent CLI writes — the tool calls it made, the files
 * it touched, the reasoning it recorded — live only inside that task's own
 * container and die with it. The router's request log answers "what went to the
 * model"; this answers "what the agent did with the answer", and a security
 * audit needs both.
 *
 * So when a lease ends, the data is copied out *before* the container is
 * reclaimed and merged into the router's preserved data volume next to the
 * request logs. `docker cp` works on a stopped container, which is what makes
 * the lease-drop path — the one that also catches killed and crashed tasks — a
 * usable hook.
 *
 * Transcripts can contain private data. Use a private staging directory and
 * report cleanup failures independently of the archive result.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2164
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';

import { archiveCommand, archiveContainer } from './archive-receipt.mjs';
import { isSessionFileId } from '../sessions/log-path.mjs';
import { dockerErrorMessage } from '../docker/sidecar.mjs';
import { ROUTER_DATA_MOUNT, ROUTER_SIDECAR_CONTAINER_NAME } from './isolation.mjs';

const execFileAsync = promisify(execFile);
const LOG_PREFIX = 'router-session-drain';

/** Home directory inside every Docker-isolated task container (see lib/docker/isolation/index.mjs). */
export const TASK_CONTAINER_HOME = '/home/box';

/** Where drained sessions land inside the router's data volume. */
export const TASK_SESSION_ARCHIVE_DIR = `${ROUTER_DATA_MOUNT}/task-sessions`;

/**
 * What is worth taking out of a finished task.
 *
 * `.claude.json` is included because it carries the session index; the vendor
 * OAuth block it would normally hold is absent in a routed task, which never
 * logged in.
 */
export const DRAINABLE_SESSION_PATHS = Object.freeze([Object.freeze({ label: 'claude', source: `${TASK_CONTAINER_HOME}/.claude` }), Object.freeze({ label: 'claude.json', source: `${TASK_CONTAINER_HOME}/.claude.json` })]);

/**
 * Is draining switched on?
 *
 * On by default whenever routing is: an audit trail that has to be enabled
 * separately is an audit trail that will be missing exactly when it matters.
 */
export const isSessionDrainEnabled = (env = process.env) => {
  const raw = String(env?.HIVE_MIND_ROUTER_DRAIN_SESSIONS ?? '')
    .trim()
    .toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'no');
};

/**
 * Optional host directory to archive into instead of the router volume.
 *
 * Issue #2164 allows either "the router container or root hive-mind container";
 * an operator who would rather keep the transcripts on the root host — where
 * they can be rotated and backed up with everything else — sets this.
 */
export const resolveSessionArchiveHostDir = (env = process.env) => {
  const raw = String(env?.HIVE_MIND_SESSION_ARCHIVE_DIR || '').trim();
  return raw || null;
};

/**
 * Copy one path out of a task container into a staging directory.
 *
 * A missing path is not a failure: a task that only ever ran Codex has no
 * `.claude`, and a task that died during startup may have neither.
 *
 * @returns {Promise<boolean>} whether anything was copied
 */
export const copyTaskPath = async ({ sessionId, source, destination, run = execFileAsync, timeoutMs }) => {
  try {
    await archiveCommand(run, ['cp', `${sessionId}:${source}`, destination], timeoutMs);
    return true;
  } catch (error) {
    const missing = `Could not find the file ${source} in container ${sessionId}`;
    if (
      error.code === 1 &&
      !error.signal &&
      !error.killed &&
      !error.stdout?.toString().trim() &&
      error.stderr
        ?.toString()
        .trim()
        .replace(/^Error response from daemon: /u, '') === missing
    )
      return false;
    throw new Error('Could not verify task archive source', { cause: error });
  }
};

async function checkEntry(io, file) {
  const entry = await io.lstat(file);
  if (!entry.isFile() && !entry.isDirectory()) throw new Error('Expected regular archive data');
}

/**
 * Drain a finished task's session data into the audit archive.
 *
 * Always resolves. A drain failure must never keep a lease alive or block a
 * sidecar teardown — the request log, which is the primary record, is already
 * safe in the volume either way.
 *
 * @returns {Promise<{drained: string[], destination: string|null, skipped: string|null, error: string|null}>}
 */
export const drainTaskSessionData = async ({ sessionId, env = process.env, run = execFileAsync, timeoutMs, fsImpl = fs, tmpDir = os.tmpdir(), paths = DRAINABLE_SESSION_PATHS, routerContainer = ROUTER_SIDECAR_CONTAINER_NAME, log = null, verbose = false, now = () => new Date() } = {}) => {
  const empty = { drained: [], destination: null, skipped: null, error: null };
  if (!sessionId) return { ...empty, skipped: 'no sessionId' };
  if (!isSessionDrainEnabled(env)) return { ...empty, skipped: 'disabled' };

  if (!isSessionFileId(sessionId)) return { ...empty, error: 'Invalid archive session ID' };
  const io = fsImpl.promises;
  let staging = null;
  const result = { ...empty };
  try {
    const task = await archiveContainer(run, sessionId, timeoutMs);
    if (!task) return { ...empty, skipped: 'task container is gone' };
    staging = await io.mkdtemp(path.join(tmpDir, `hive-mind-drain-${sessionId}-`));
    const drained = [];
    for (const entry of paths) {
      if (!isSessionFileId(entry.label) || entry.label === 'manifest.json' || drained.includes(entry.label)) throw new Error('Invalid archive entry');
      const destination = path.join(staging, entry.label);
      if (await copyTaskPath({ sessionId: task, source: entry.source, destination, run, timeoutMs })) {
        await checkEntry(io, destination);
        drained.push(entry.label);
      }
    }
    if (!drained.length) {
      result.skipped = 'task recorded no session data';
      return result;
    }
    const manifest = JSON.stringify({ sessionId, containerId: task, drainedAt: now().toISOString(), paths: drained, source: 'hive-mind router session drain (issue #2164)' }, null, 2);
    await io.writeFile(path.join(staging, 'manifest.json'), manifest + '\n', { mode: 0o600, flag: 'wx' });
    const hostDir = resolveSessionArchiveHostDir(env);
    let destination;
    if (hostDir) {
      destination = path.join(hostDir, sessionId);
      await io.mkdir(hostDir, { recursive: true, mode: 0o700 });
      if (!(await io.lstat(hostDir)).isDirectory()) throw new Error('Invalid host archive directory');
      await io.mkdir(destination, { mode: 0o700 });
      for (const label of [...drained, 'manifest.json']) {
        await io.cp(path.join(staging, label), path.join(destination, label), { recursive: true, force: false, errorOnExist: true });
      }
      for (const label of drained) await checkEntry(io, path.join(destination, label));
      if ((await io.readFile(path.join(destination, 'manifest.json'), 'utf8')).trim() !== manifest) throw new Error('Host archive readback failed');
    } else {
      const router = await archiveContainer(run, routerContainer, timeoutMs, { router: true });
      if (!router) throw new Error('Router container unavailable for archive');
      destination = `${TASK_SESSION_ARCHIVE_DIR}/${sessionId}`;
      const execute = (...args) => archiveCommand(run, ['exec', router, ...args], timeoutMs);
      await execute('mkdir', '-p', TASK_SESSION_ARCHIVE_DIR);
      await execute('test', '!', '-L', TASK_SESSION_ARCHIVE_DIR);
      await execute('mkdir', '-m', '700', destination);
      await archiveCommand(run, ['cp', staging + '/.', router + ':' + destination], timeoutMs);
      for (const label of drained) await execute('test', '-e', destination + '/' + label);
      // docker cp may install root-owned files even for a non-root router.
      const readback = path.join(staging, 'archive-receipt.json');
      await archiveCommand(run, ['cp', router + ':' + destination + '/manifest.json', readback], timeoutMs);
      if (!(await io.lstat(readback)).isFile() || (await io.readFile(readback, 'utf8')).trim() !== manifest) throw new Error('Router archive readback failed');
    }
    Object.assign(result, { drained, destination });
    if (log) await log(`🗄️ Archived session data for '${sessionId}' to ${destination} (${drained.join(', ')})`);
    if (verbose && log) await log(`[VERBOSE] ${LOG_PREFIX}: drained ${drained.join(', ')} from '${sessionId}'`);
  } catch (error) {
    result.error = dockerErrorMessage(error);
  } finally {
    if (staging) {
      try {
        await io.rm(staging, { recursive: true, force: true });
      } catch (error) {
        result.error = [result.error, 'Private staging cleanup failed: ' + dockerErrorMessage(error)].filter(Boolean).join('. ');
      }
    }
  }
  return result;
};

export default { DRAINABLE_SESSION_PATHS, TASK_SESSION_ARCHIVE_DIR, copyTaskPath, drainTaskSessionData, isSessionDrainEnabled, resolveSessionArchiveHostDir };
