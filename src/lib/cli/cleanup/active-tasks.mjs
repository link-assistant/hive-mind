import { withTarget } from '../../git-hosting/context.mjs';
import { readHeadBranch } from '../../github/pulls/head-branch.mjs';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { wrapRunnerWithTransientRetry } from '../../github/operation-retry.mjs';
import { extractTaskRefsFromCommand } from './index.mjs';

// Issue #3552: the `gh` calls below are retried on transient GitHub faults.
export const execFileAsync = wrapRunnerWithTransientRetry(promisify(execFile));

/** Bound child processes and keep the event loop responsive during cleanup. */
export async function tryExecAsync(cmd, args, options = {}) {
  try {
    const { stdout } = await execFileAsync(cmd, args, { encoding: 'utf8', killSignal: 'SIGKILL', timeout: options.timeout ?? 20000, maxBuffer: 64 * 1024 * 1024, ...options });
    return stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Collect task references (owner/repo/number/type) from running solve/hive
 * processes by scanning /proc/<pid>/cmdline.
 *
 * @returns {Promise<Array<{owner, repo, type, number}>>}
 */
export async function listActiveTaskRefsFromProc({ sameMountNamespace = false } = {}) {
  const refs = [];
  const seen = new Set();
  let pids;
  try {
    pids = (await fs.promises.readdir('/proc')).filter(name => /^\d+$/.test(name));
  } catch {
    return refs;
  }
  // Read every cmdline concurrently; the loop below keeps the /proc order.
  const cmdlines = await Promise.all(
    pids.map(pid =>
      fs.promises.readFile(`/proc/${pid}/cmdline`, 'utf8').then(
        raw => raw.replace(/\0/g, ' ').trim(),
        () => null
      )
    )
  );
  const namespace = sameMountNamespace ? await fs.promises.readlink('/proc/self/ns/mnt').catch(() => null) : null;
  for (const [index, cmdline] of cmdlines.entries()) {
    if (!cmdline || !/(?:github\.com|gitlab\.com|bitbucket\.org)/i.test(cmdline)) continue;
    const taskRefs = extractTaskRefsFromCommand(cmdline);
    if (namespace && taskRefs.length) {
      const taskNamespace = await fs.promises.readlink(`/proc/${pids[index]}/ns/mnt`).catch(() => null);
      if (taskNamespace && taskNamespace !== namespace) continue;
    }
    for (const ref of taskRefs) {
      const key = `${ref.provider || 'github'}/${ref.owner}/${ref.repo}#${ref.number}:${ref.type}`;
      if (!seen.has(key)) {
        seen.add(key);
        refs.push(ref);
      }
    }
  }
  return refs;
}

/**
 * Discover currently-running isolation session UUIDs from start-command's live
 * session managers (screen / tmux). These names are the session UUIDs.
 *
 * @deprecated Superseded by {@link listSessionTasks}, which sources every
 * session (active *and* finished) from the single `$ --list` catalog rather
 * than re-deriving liveness from `screen -ls`/`tmux ls`. Retained as a
 * documented building block (issue #1848 case study) and for callers that only
 * want live screen/tmux UUIDs without start-command.
 *
 * @returns {Promise<string[]>}
 */
export async function listLiveSessionIds() {
  const ids = new Set();

  const screenOut = await tryExecAsync('screen', ['-ls']);
  if (screenOut) {
    for (const m of screenOut.matchAll(/^\s*\d+\.([0-9a-f-]{8,})\s/gim)) {
      ids.add(m[1]);
    }
  }

  const tmuxOut = await tryExecAsync('tmux', ['ls', '-F', '#{session_name}']);
  if (tmuxOut) {
    for (const line of tmuxOut.split('\n')) {
      const name = line.trim();
      if (/^[0-9a-f-]{8,}$/i.test(name)) ids.add(name);
    }
  }

  return [...ids];
}

/**
 * Query `$ --status <uuid>` for each live session and extract task references
 * from executing sessions' command lines. Optional; reuses isolation-runner.
 *
 * @deprecated Superseded by {@link listSessionTasks} (issue #1927 review), which
 * reads the whole catalog from one `$ --list` call instead of N per-session
 * `$ --status` queries and also surfaces finished sessions. Kept for the issue
 * #1848 case study and backward compatibility.
 *
 * @param {string[]} sessionIds
 * @returns {Promise<Array<{owner, repo, type, number}>>}
 */
export async function listActiveTaskRefsFromSessions(sessionIds) {
  if (!sessionIds || sessionIds.length === 0) return [];
  let querySessionStatus;
  let isTerminalSessionStatus;
  try {
    ({ querySessionStatus, isTerminalSessionStatus } = await import('../../docker/isolation/index.mjs'));
  } catch {
    return [];
  }
  const refs = [];
  const seen = new Set();
  for (const id of sessionIds) {
    let status;
    try {
      status = await querySessionStatus(id);
    } catch {
      continue;
    }
    if (!status || !status.exists) continue;
    if (status.status && isTerminalSessionStatus(status.status)) continue;
    if (!status.command) continue;
    for (const ref of extractTaskRefsFromCommand(status.command)) {
      const key = `${ref.provider || 'github'}/${ref.owner}/${ref.repo}#${ref.number}:${ref.type}`;
      if (!seen.has(key)) {
        seen.add(key);
        refs.push({
          ...ref,
          sessionId: status.uuid || id,
          sessionName: status.sessionName || id,
          status: status.status || null,
          workspace: status.workingDirectory || null,
        });
      }
    }
  }
  return refs;
}

/**
 * Resolve the head branch of a PR via `gh pr view`. Returns null on failure
 * (offline, no gh, not found) — callers fall back to issue-prefix matching.
 *
 * @param {{owner, repo, number}} ref
 * @returns {Promise<string|null>}
 */
export async function resolvePrHeadBranch(ref) {
  const out = await withTarget(ref, () => readHeadBranch(tryExecAsync, ref));
  return out || null;
}

/**
 * Enumerate ALL tasks known to start-command from the single `$ --list` source
 * (issue #1927 review): one record per GitHub issue/PR reference found in each
 * session's command line, carrying that session's id/name/status/workspace and a
 * `terminal` flag (whether the session has finished). Unlike
 * {@link listActiveTaskRefsFromSessions}, this includes *completed* sessions so a
 * stale `gh-issue-solver-*` folder can be annotated with the PR and session it
 * once belonged to — even after the task is no longer running.
 *
 * This consolidates session enumeration onto start-command's own `$ --list`
 * (which knows every session, not just the ones still alive in screen/tmux) so
 * `/queue`, `/limits`, the monitor and cleanup all read the same `$` data.
 *
 * @param {Object} [options]
 * @param {boolean} [options.verbose=false]
 * @param {boolean} [options.resolveBranches=false] - resolve PR head branches via gh
 * @returns {Promise<Array<{owner, repo, type, number, branch: string|null, sessionId: string|null, sessionName: string|null, status: string|null, exitCode: number|null, isolation: string|null, workspace: string|null, terminal: boolean, startTime: string|null}>>}
 */
export async function listSessionTasks(options = {}) {
  const { verbose = false, resolveBranches = false } = options;
  let listIsolationSessions;
  let isTerminalSessionStatus;
  try {
    ({ listIsolationSessions, isTerminalSessionStatus } = await import('../../docker/isolation/index.mjs'));
  } catch {
    return [];
  }

  let sessions;
  try {
    sessions = await listIsolationSessions(verbose);
  } catch {
    return [];
  }

  // Newest session first, so when several sessions worked the same issue/PR the
  // most recent one is the match a folder gets annotated with.
  const sorted = [...sessions].sort((a, b) => new Date(b.startTime || 0).getTime() - new Date(a.startTime || 0).getTime());

  const tasks = [];
  for (const session of sorted) {
    if (!session || !session.command) continue;
    const terminal = !!(session.status && isTerminalSessionStatus(session.status));
    for (const ref of extractTaskRefsFromCommand(session.command)) {
      tasks.push({
        ...ref,
        branch: null,
        sessionId: session.uuid || null,
        sessionName: session.sessionName || null,
        status: session.status || null,
        exitCode: session.exitCode ?? null,
        isolation: session.isolation || null,
        workspace: session.workingDirectory || null,
        terminal,
        startTime: session.startTime || null,
      });
    }
  }

  if (resolveBranches) {
    const branchCache = new Map();
    for (const task of tasks) {
      if (task.type !== 'pull') continue;
      const key = `${task.provider || 'github'}/${task.owner}/${task.repo}#${task.number}`;
      if (!branchCache.has(key)) branchCache.set(key, await resolvePrHeadBranch(task));
      task.branch = branchCache.get(key);
    }
  }

  return tasks;
}

/**
 * Build the full active-task list, resolving PR head branches where possible.
 *
 * @param {Object} [options]
 * @param {boolean} [options.useSessions=true] - also consult `$ --list` sessions
 * @param {boolean} [options.resolveBranches=true] - resolve PR head branches via gh
 * @param {boolean} [options.excludeDocker=false] - restrict activity to tasks sharing this installation
 * @param {Array} [options.sessionTasks] - pre-fetched `listSessionTasks()` result to reuse
 * @returns {Promise<Array<{owner, repo, type, number, branch: string|null}>>}
 */
export async function getActiveTasks(options = {}) {
  const { useSessions = true, resolveBranches = true, sessionTasks = null, excludeDocker = false } = options;
  const refs = [...(await listActiveTaskRefsFromProc({ sameMountNamespace: excludeDocker }))];
  const seen = new Set(refs.map(r => `${r.provider || 'github'}/${r.owner}/${r.repo}#${r.number}:${r.type}`));

  if (useSessions) {
    // Active = sessions start-command still reports as non-terminal. Reuse the
    // shared `$ --list` enumeration (optionally pre-fetched by the caller so the
    // catalog is read only once).
    const allSessionTasks = sessionTasks || (await listSessionTasks({ verbose: false, resolveBranches: false }));
    for (const task of allSessionTasks) {
      if (task.terminal || (excludeDocker && task.isolation === 'docker')) continue;
      const key = `${task.provider || 'github'}/${task.owner}/${task.repo}#${task.number}:${task.type}`;
      if (!seen.has(key)) {
        seen.add(key);
        refs.push(task);
      }
    }
  }

  const tasks = [];
  for (const ref of refs) {
    let branch = ref.branch || null;
    if (!branch && ref.type === 'pull' && resolveBranches) {
      branch = await resolvePrHeadBranch(ref);
    }
    tasks.push({ ...ref, branch });
  }
  return tasks;
}
