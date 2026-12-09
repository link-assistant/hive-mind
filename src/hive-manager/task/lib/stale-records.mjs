/**
 * PID-namespace-aware stale check for `hive-manager tasks cleanup-dry-run`
 * (issue #4261, Section 11.1).
 *
 * start-command's own `--cleanup-dry-run` calls `process.kill(record.pid, 0)`.
 * That only means something in the PID namespace that recorded the PID. The bot
 * launches task wrappers in its own container, so from the host or a workspace
 * container every live task looks like "process N no longer running".
 *
 * Here a missing PID is proof only when the task's owner file says the PID was
 * recorded on this host and in this PID namespace. Otherwise the check falls
 * back to the Docker container state and to recent log activity, and reports
 * the task as unknown when neither settles it.
 */
import { execFile } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import { promisify } from 'node:util';
import { execErrorText, firstErrorLine, isDockerSocketPermissionError } from '../../../docker-socket-access.lib.mjs';
import { currentTaskOwner, readTaskOwnerNamespace } from '../../../task-owner-namespace.lib.mjs';

const execFileAsync = promisify(execFile);

/** start-command's own age limit for executing records. */
export const STALE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** A log or activity file written this recently means the task is alive. */
export const RECENT_ACTIVITY_MS = 15 * 60 * 1000;

const LIVE_CONTAINER_STATES = new Set(['running', 'paused', 'restarting']);
const DEAD_CONTAINER_STATES = new Set(['exited', 'dead', 'missing']);

export const UNKNOWN_DIFFERENT_NAMESPACE = 'unknown (different PID namespace)';
export const UNKNOWN_NAMESPACE_NOT_RECORDED = 'unknown (PID namespace not recorded)';

function timeOf(value) {
  const time = new Date(value || 0).getTime();
  return Number.isFinite(time) ? time : 0;
}

function formatDuration(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

/** The Docker container a record runs in, if any. */
export function recordContainerName(record) {
  const options = record?.options || {};
  if (options.isolated !== 'docker') return null;
  return options.sessionName || options.containerId || null;
}

/**
 * Whether the record's PID was written in the current host and PID namespace.
 *
 * @returns {'same'|'different'|'unknown'}
 */
export function compareTaskOwner(record, owner, self) {
  if (!owner) return 'unknown';
  if (owner.hostname !== self.hostname) return 'different';
  if (!owner.pidNamespace || !self.pidNamespace) return 'unknown';
  if (owner.pidNamespace !== self.pidNamespace) return 'different';
  // A later attempt (for example a resume started from another namespace)
  // replaced the PID after the owner file was written.
  const attemptStart = timeOf(record?.attempt?.startedAt);
  if (attemptStart && owner.recordedAt && attemptStart > timeOf(owner.recordedAt)) return 'unknown';
  return 'same';
}

/** `process.kill(pid, 0)` without killing anything; EPERM means it exists. */
export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** `docker container inspect` state of `name`: {state, error, permissionDenied}. */
export async function inspectContainerState(name, { exec = execFileAsync } = {}) {
  try {
    const { stdout } = await exec('docker', ['container', 'inspect', '--format', '{{.State.Status}}', name], { encoding: 'utf8', timeout: 20000 });
    return { state: String(stdout || '').trim() || null, error: null, permissionDenied: false };
  } catch (error) {
    const text = execErrorText(error);
    if (/no such (container|object)/i.test(text)) return { state: 'missing', error: null, permissionDenied: false };
    return { state: null, error: firstErrorLine(text) || 'docker inspect failed', permissionDenied: isDockerSocketPermissionError(text) };
  }
}

/** Newest mtime of the record's log and attempt activity file, or null. */
export async function latestLogActivity(record, { stat = file => fsp.stat(file) } = {}) {
  if (!record?.logPath) return null;
  const files = [record.logPath];
  if (record.attempt?.number) files.push(`${record.logPath}.attempt-${record.attempt.number}.activity`);
  let latest = null;
  for (const file of files) {
    try {
      const { mtimeMs } = await stat(file);
      if (latest === null || mtimeMs > latest) latest = mtimeMs;
    } catch {
      // Missing files are not evidence either way.
    }
  }
  return latest;
}

/** What start-command's own `--cleanup` would call stale from this namespace. */
export function naiveStaleReason(record, { isAlive = isProcessAlive, now = Date.now(), platform = process.platform } = {}) {
  if (record?.status !== 'executing' || record.options?.launchPending) return null;
  if (record.pid && record.platform === platform && !isAlive(record.pid)) return `process ${record.pid} no longer running`;
  const age = now - timeOf(record.startTime);
  return age > STALE_MAX_AGE_MS ? `running for ${formatDuration(age)}` : null;
}

/**
 * Classify one executing record.
 *
 * @returns {Promise<{uuid: string, state: 'stale'|'active'|'unknown', status: string, reason: string, namespace: string, container: string|null, dockerError: string|null, permissionDenied: boolean}>}
 */
export async function classifyExecutingRecord(record, deps) {
  const { self, now = Date.now(), platform = process.platform, isAlive = isProcessAlive, inspectContainer = inspectContainerState, logActivity = latestLogActivity, readOwner = readTaskOwnerNamespace } = deps;
  const container = recordContainerName(record);
  const owner = await readOwner(record.uuid);
  const namespace = compareTaskOwner(record, owner, self);
  const result = { uuid: record.uuid, container, namespace, owner, dockerError: null, permissionDenied: false };
  const done = (state, status, reason) => ({ ...result, state, status, reason });

  if (record.options?.launchPending) return done('active', 'active', 'launch still in progress');

  let containerState = null;
  if (container) {
    const inspected = await inspectContainer(container);
    containerState = inspected.state;
    result.dockerError = inspected.error;
    result.permissionDenied = inspected.permissionDenied;
  }
  // A live container outranks every PID check, in any namespace.
  if (LIVE_CONTAINER_STATES.has(containerState)) return done('active', 'active', `container ${container} is ${containerState}`);

  const age = now - timeOf(record.startTime);
  if (namespace === 'same' && record.pid && record.platform === platform) {
    if (!isAlive(record.pid)) return done('stale', 'stale', `process ${record.pid} no longer running (recorded in this PID namespace)`);
    if (age > STALE_MAX_AGE_MS) return done('stale', 'stale', `running for ${formatDuration(age)} (max: 24 h)`);
    return done('active', 'active', `process ${record.pid} is running`);
  }

  if (DEAD_CONTAINER_STATES.has(containerState)) {
    return done('stale', 'stale', containerState === 'missing' ? `container ${container} no longer exists` : `container ${container} is ${containerState}`);
  }
  const activity = await logActivity(record);
  if (activity !== null && now - activity <= RECENT_ACTIVITY_MS) return done('active', 'active', `log updated ${formatDuration(now - activity)} ago`);

  const status = namespace === 'different' ? UNKNOWN_DIFFERENT_NAMESPACE : UNKNOWN_NAMESPACE_NOT_RECORDED;
  const evidence = [];
  if (container) evidence.push(containerState ? `container ${container} is ${containerState}` : `container state unavailable${result.dockerError ? ` (${result.dockerError})` : ''}`);
  evidence.push(activity === null ? 'no log activity found' : `log last updated ${formatDuration(now - activity)} ago`);
  return done('unknown', status, evidence.join('; '));
}

/**
 * Classify every executing record and compare with start-command's own check.
 *
 * @returns {Promise<{stale: object[], unknown: object[], active: object[], unconfirmedByNaive: object[], permissionDenied: boolean, self: object}>}
 */
export async function classifyExecutingRecords(records, deps = {}) {
  const self = deps.self || (await currentTaskOwner());
  const now = deps.now ?? Date.now();
  const options = { ...deps, self, now };
  const groups = { stale: [], unknown: [], active: [], unconfirmedByNaive: [], permissionDenied: false, self };
  for (const record of records || []) {
    if (record?.status !== 'executing' || !record.uuid) continue;
    const item = { ...(await classifyExecutingRecord(record, options)), record };
    groups[item.state].push(item);
    if (item.permissionDenied) groups.permissionDenied = true;
    if (item.state !== 'stale' && naiveStaleReason(record, options)) groups.unconfirmedByNaive.push(item);
  }
  return groups;
}

function describePid(item, self) {
  const { record, owner } = item;
  if (!record.pid) return 'N/A';
  if (item.namespace === 'same') return String(record.pid);
  if (!owner) return `${record.pid} (no owner namespace recorded)`;
  return `${record.pid} (recorded on ${owner.hostname} ${owner.pidNamespace || 'unknown namespace'}; this check runs on ${self.hostname} ${self.pidNamespace || 'unknown namespace'})`;
}

function recordLines(item, self, { status = null } = {}) {
  const { record } = item;
  const lines = [`  UUID: ${record.uuid}`];
  if (record.options?.sessionName) lines.push(`  Session: ${record.options.sessionName}`);
  if (record.startTime) lines.push(`  Started: ${new Date(record.startTime).toISOString()}`);
  lines.push(`  PID: ${describePid(item, self)}`);
  if (status) lines.push(`  Status: ${status}`);
  lines.push(`  ${item.state === 'unknown' ? 'Evidence' : 'Reason'}: ${item.reason}`, '');
  return lines;
}

/** Human-readable dry-run report. Command lines are left out on purpose. */
export function formatStaleReport(groups, { dryRun = true } = {}) {
  const { self } = groups;
  const lines = [];
  if (groups.stale.length) {
    lines.push(`Found ${groups.stale.length} stale record(s)${dryRun ? ' that would be cleaned up' : ''}:`, '');
    for (const item of groups.stale) lines.push(...recordLines(item, self));
  } else {
    lines.push('No stale records found.', '');
  }
  if (groups.unknown.length) {
    lines.push(`${groups.unknown.length} executing record(s) could not be checked from this PID namespace and are NOT counted as stale:`, '');
    for (const item of groups.unknown) lines.push(...recordLines(item, self, { status: item.status }));
  }
  if (groups.active.length) {
    lines.push(`${groups.active.length} executing record(s) are active:`);
    for (const item of groups.active) lines.push(`  ${item.record.uuid}: ${item.reason}`);
    lines.push('');
  }
  if (groups.permissionDenied) lines.push('Note: Docker container state could not be read because Docker socket access was denied; see the error above.', '');
  if (dryRun && groups.stale.length) lines.push('Run `hive-manager tasks cleanup` to clean up the stale records.');
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}
