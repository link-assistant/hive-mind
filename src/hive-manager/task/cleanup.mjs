/**
 * `hive-manager tasks cleanup-dry-run` / `tasks cleanup` (issue #4261, Section 11).
 *
 * Without a target, stale executing records are found with a PID-namespace
 * aware check (see lib/stale-records.mjs) instead of start-command's own
 * `process.kill(pid, 0)`, which flags every task launched from the bot's
 * container as stale when run from the host.
 *
 * With a target, the execution's Docker objects are removed by
 * `$ --cleanup <target>` as before, but:
 * - a Docker socket permission failure is reported with a fix, and
 * - a container the bot keeps for resume is only removed with the opt-in
 *   `--discard-retained`, which needs no `backup-container` tarball.
 */
import { execFile, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { formatDockerSocketPermissionError, isDockerSocketPermissionError, probeDockerAccess } from '../../docker-socket-access.lib.mjs';
import { classifyExecutingRecords, formatStaleReport, recordContainerName } from './lib/stale-records.mjs';

const execFileAsync = promisify(execFile);

export const usage = `Usage: hive-manager tasks cleanup-dry-run [UUID|SESSION] [--discard-retained]
       hive-manager tasks cleanup [UUID|SESSION] [--discard-retained]

Without UUID: find executing records whose task is gone. A PID only counts as
dead when it was recorded in this host's PID namespace; otherwise the Docker
container state and recent log activity decide, and undecided tasks are shown
as "unknown (different PID namespace)" instead of stale.

With UUID: remove the execution's Docker container and snapshot images
(\`$ --cleanup\`). A container the bot keeps for resume (retained for resume,
stopped by the user, paused or awaiting an explicit resume) is kept unless
--discard-retained is given.

  --discard-retained  Remove a retained container without a backup-container
                      tarball. Use it only after the task has been reported;
                      the task can no longer be resumed afterwards.
`;

/** Split the CLI arguments; unknown arguments are passed to `$` unchanged. */
export function parseCleanupArgs(argv) {
  const parsed = { apply: false, discardRetained: false, help: false, target: null, passthrough: [] };
  for (const arg of argv) {
    if (arg === '--apply') parsed.apply = true;
    else if (arg === '--discard-retained') parsed.discardRetained = true;
    else if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (!parsed.target && !arg.startsWith('-')) parsed.target = arg;
    else parsed.passthrough.push(arg);
  }
  return parsed;
}

async function readJson(args) {
  try {
    const { stdout } = await execFileAsync('$', args, { encoding: 'utf8', timeout: 60000, maxBuffer: 32 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

/** Every record start-command lists, or null when `$ --list` is unusable. */
export async function listExecutionRecords({ read = readJson } = {}) {
  const listed = await read(['--list', '--output-format', 'json']);
  const executions = Array.isArray(listed) ? listed : listed?.executions;
  return Array.isArray(executions) ? executions : null;
}

/** The stored record of one execution, or null when it cannot be read. */
export async function readExecutionRecord(target, { read = readJson } = {}) {
  const record = await read(['--status', target, '--output-format', 'json']);
  return record && typeof record === 'object' && record.uuid ? record : null;
}

/** Why the bot keeps this container, or null. */
export async function retainedReason(container, { loadProtected } = {}) {
  if (!container) return null;
  try {
    const load =
      loadProtected ||
      (async () => {
        const { getProtectedTaskContainerNames } = await import('../../session-store.lib.mjs');
        return getProtectedTaskContainerNames();
      });
    const names = await load();
    return names.has(container) ? 'retained for resume by the bot (paused, stopped by the user, or awaiting resume)' : null;
  } catch {
    return null;
  }
}

/** Run `$` with output captured, then replay it and explain a socket failure. */
export function runStartCommand(args, { spawn = spawnSync, stdout = process.stdout, stderr = process.stderr } = {}) {
  const result = spawn('$', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.stdout) stdout.write(result.stdout);
  if (result.stderr) stderr.write(result.stderr);
  const combined = `${result.stdout || ''}\n${result.stderr || ''}`;
  if (isDockerSocketPermissionError(combined)) {
    const line = combined.split('\n').find(text => isDockerSocketPermissionError(text));
    stderr.write(`hive-manager: ${formatDockerSocketPermissionError(line)}\n`);
  }
  return result.status ?? 1;
}

/**
 * The targeted cleanup plan, before anything runs.
 *
 * @returns {{action: 'passthrough'|'keep'|'refuse'|'discard'|'docker-error', lines: string[], error?: string}}
 */
export function planTargetedCleanup({ record, dryRun, discardRetained, retained, dockerAccess }) {
  const container = recordContainerName(record);
  if (!record || !container) return { action: 'passthrough', lines: [] };
  if (dockerAccess && !dockerAccess.ok) return { action: 'docker-error', lines: [], error: dockerAccess.error };
  const keepContainer = Boolean(record.options?.keepContainer);
  if (retained && !discardRetained) {
    const lines = [`Container ${container} of execution ${record.uuid} is ${retained}.`, dryRun ? 'Would keep it: nothing would be removed.' : 'It was kept: nothing was removed.', 'After the task has been reported, rerun with --discard-retained to remove it without a backup,', 'or use `hive-manager tasks backup-container` and `tasks cleanup-backed-up` to keep a copy.'];
    return dryRun ? { action: 'keep', lines } : { action: 'refuse', lines };
  }
  if (!retained && !keepContainer) return { action: 'passthrough', lines: [] };
  const why = [keepContainer && 'started with keepContainer', retained].filter(Boolean).join('; ');
  const lines = discardRetained ? [`${dryRun ? 'Would discard' : 'Discarding'} retained container ${container} of execution ${record.uuid} (${why}).`, `No backup is made; the task ${dryRun ? 'could' : 'can'} no longer be resumed afterwards. A running container is never removed; stop it first.`] : [`Container ${container} of execution ${record.uuid} was ${why}; it is not retained for resume by the bot.`];
  return { action: 'discard', lines };
}

async function cleanupTarget(options, deps) {
  const { target, apply, discardRetained, passthrough } = options;
  const { out, err } = deps;
  const startArgs = [apply ? '--cleanup' : '--cleanup-dry-run', target, ...passthrough];
  const record = await (deps.readRecord || readExecutionRecord)(target);
  const container = recordContainerName(record);
  const dockerAccess = container ? (deps.probeDocker || probeDockerAccess)() : null;
  const retained = container && dockerAccess?.ok !== false ? await (deps.retainedReason || retainedReason)(container) : null;
  const plan = planTargetedCleanup({ record, dryRun: !apply, discardRetained, retained, dockerAccess });
  if (plan.action === 'docker-error') {
    err.write(`hive-manager: ${plan.error}\n`);
    return 1;
  }
  if (plan.lines.length) (plan.action === 'refuse' ? err : out).write(`${plan.lines.join('\n')}\n`);
  if (plan.action === 'keep') return 0;
  if (plan.action === 'refuse') return 1;
  return (deps.runStart || runStartCommand)(startArgs, { stdout: out, stderr: err });
}

async function cleanupAll(options, deps) {
  const { apply, passthrough } = options;
  const { out, err } = deps;
  const records = await (deps.listRecords || listExecutionRecords)();
  if (!records) {
    err.write('hive-manager: cannot read execution records with `$ --list --output-format json`; nothing was checked.\n');
    return 1;
  }
  const groups = await classifyExecutingRecords(records, deps.classify || {});
  if (groups.permissionDenied) {
    const denied = [...groups.stale, ...groups.unknown, ...groups.active].find(item => item.permissionDenied);
    err.write(`hive-manager: ${formatDockerSocketPermissionError(denied?.dockerError)}\n`);
  }
  out.write(formatStaleReport(groups, { dryRun: !apply }));
  if (!apply || !groups.stale.length) return 0;
  // `$ --cleanup` repeats start-command's own PID check. Run it only when that
  // check cannot hit a task this one could not prove stale.
  if (groups.unconfirmedByNaive.length) {
    err.write(`hive-manager: refusing to run \`$ --cleanup\`: start-command's own PID check would also mark ${groups.unconfirmedByNaive.length} record(s) above as stale although they are active or unknown here (${groups.unconfirmedByNaive.map(item => item.record.uuid).join(', ')}).\n`);
    err.write('Run the cleanup in the PID namespace that launched the tasks, for example `hive-manager deploy tasks cleanup`.\n');
    return 1;
  }
  return (deps.runStart || runStartCommand)(['--cleanup', ...passthrough], { stdout: out, stderr: err });
}

/** Entry point; returns the exit code. */
export async function runTaskCleanup(argv, deps = {}) {
  const options = parseCleanupArgs(argv);
  const out = deps.stdout || process.stdout;
  const err = deps.stderr || process.stderr;
  if (options.help) {
    out.write(usage);
    return 0;
  }
  const context = { ...deps, out, err };
  if (options.target) return cleanupTarget(options, context);
  if (options.discardRetained) {
    err.write('hive-manager: --discard-retained needs the UUID or session name of one execution.\n');
    return 1;
  }
  return cleanupAll(options, context);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = await runTaskCleanup(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`hive-manager: ${error.message}\n`);
    process.exitCode = 1;
  }
}
