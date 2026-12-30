/** Runtime enforcement and reporting for Docker task disk limits (issue #449). */
import { getCommandStreamDollar } from '../cli/start-command-cli.mjs';
import { boundedProbe, probeCommand } from '../runtime/probe-deadline.mjs';
import { confirmedDockerResult } from './receipt.mjs';
import { detectContainerDiskLimitBreach } from './container-resource-limits.mjs';

function formatResourceLimitBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'unknown';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

export function formatContainerResourceLimitExceededSection(sessionInfo) {
  const breach = sessionInfo?.containerResourceLimitExceeded;
  if (breach?.resource !== 'disk') return '';
  const action = breach.stopped === false ? 'The task container could not be stopped when the limit was detected.' : breach.stopped === true ? 'The task container was stopped.' : 'A container stop was requested.';
  return [`🛑 *Container resource limit exceeded*`, `Writable layer: ${formatResourceLimitBytes(breach.observedBytes)} used; limit ${formatResourceLimitBytes(breach.limitBytes)}.`, action].join('\n');
}

// The name may be reused while a large writable layer is being measured.
// Bind the measurement to the same immutable ID that the stop will target.
const fullId = /^[a-f0-9]{64}$/u;
const format = '[' + ['.Id', '.Name', '(index .Config.Labels "start-command.uuid")', '.SizeRw', '.State.Status'].map(field => '{{json ' + field + '}}').join(',') + ']';
export async function measureQuotaLayer({ containerName, executionUuid, observedContainerId }) {
  if (!containerName || (!executionUuid && !fullId.test(observedContainerId))) return null;
  const $ = await getCommandStreamDollar();
  const measurement = await probeCommand($, { mirror: false })`docker container inspect --size --format ${format} -- ${observedContainerId || containerName}`;
  if (measurement.code !== 0 || measurement.signal) return null;
  let fields;
  try {
    fields = JSON.parse(measurement.stdout.toString());
  } catch {
    return null;
  }
  if (!Array.isArray(fields) || fields.length !== 5) return null;
  const [id, name, uuid, bytes, state] = fields;
  if (!fullId.test(id) || (observedContainerId && id !== observedContainerId) || name !== '/' + containerName || (executionUuid && uuid !== executionUuid) || state !== 'running' || !Number.isSafeInteger(bytes) || bytes < 0) return null;
  return { id, bytes };
}

// Store failure must not defer the urgent stop or escape the monitor.
async function persistBreach(persistSnapshot, sessionName) {
  try {
    const saved = await boundedProbe('disk limit snapshot', persistSnapshot, AbortSignal.timeout(5000), sessionName);
    if (saved !== false) return saved === true ? true : undefined;
  } catch {
    // The monitor retries on its next snapshot.
  }
  console.warn(`[session-monitor] Disk limit snapshot unconfirmed for ${sessionName}`);
  return false;
}

export async function enforceContainerDiskLimitForSession(sessionName, sessionInfo, containerBytes, { verbose = false, killContainer = null, persistSnapshot = () => {} } = {}) {
  // Issue #2408: a session resumed from a snapshot keeps what its earlier
  // containers wrote in image layers; that usage still counts toward the limit.
  const inheritedBytes = Number.isFinite(sessionInfo?.containerFilesystemInheritedBytes) ? sessionInfo.containerFilesystemInheritedBytes : 0;
  const observedBytes = Number.isFinite(containerBytes) ? containerBytes + inheritedBytes : containerBytes;
  if (verbose && inheritedBytes > 0 && Number.isFinite(containerBytes)) {
    console.log(`[VERBOSE] Session ${sessionName} disk usage: ${formatResourceLimitBytes(containerBytes)} in this container + ${formatResourceLimitBytes(inheritedBytes)} carried from earlier containers`);
  }
  const breach = detectContainerDiskLimitBreach({ limitBytes: sessionInfo?.containerResourceLimits?.diskBytes, observedBytes });
  if (!breach) return null;
  const id = sessionInfo.observedContainerId;
  const target = id || sessionInfo.containerName || sessionInfo.dockerContainerName || sessionInfo.sessionId || sessionName;
  const initial = { ...breach, observedAt: new Date().toISOString() };
  sessionInfo.containerResourceLimitExceeded = initial;
  const firstWrite = persistBreach(persistSnapshot, sessionName);
  const stop =
    killContainer ||
    (async (containerName, killVerbose) => {
      const { killDockerContainer } = await import('./container-control.mjs');
      return killDockerContainer(containerName, killVerbose);
    });
  let result;
  try {
    if ((id && !fullId.test(id)) || (!id && !killContainer)) throw new Error('Container identity unavailable');
    result = await stop(target, verbose);
  } catch (error) {
    result = { success: false, error: error?.message || String(error) };
  }
  const stopped = confirmedDockerResult(result) && result.success === true;
  const enforcement = { ...initial, stopped, error: stopped ? null : result?.error || 'Stop unconfirmed' };
  if (sessionInfo.containerResourceLimitExceeded !== initial || sessionInfo.observedContainerId !== id) {
    await firstWrite;
    if (sessionInfo.containerResourceLimitExceeded === initial) delete sessionInfo.containerResourceLimitExceeded;
    return null;
  }
  sessionInfo.containerResourceLimitExceeded = enforcement;
  const [, saved] = await Promise.all([firstWrite, persistBreach(persistSnapshot, sessionName)]);
  if (saved !== undefined) enforcement.persisted = saved;
  const message = `Session ${sessionName} exceeded its Docker writable-layer limit (${formatResourceLimitBytes(observedBytes)} > ${formatResourceLimitBytes(breach.limitBytes)})`;
  if (stopped) console.warn(`[session-monitor] ${message}; container stopped`);
  else console.error(`[session-monitor] ${message}; Docker stop unconfirmed`);
  return enforcement;
}
