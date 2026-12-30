import { boundedProbe } from '../../runtime/probe-deadline.mjs';
import { measureQuotaLayer } from '../../docker/container-resource-monitor.mjs';

/**
 * How long a docker writable-layer measurement stays good enough while the
 * session is still running (issue #2189).
 *
 * `docker ps --size` walks the container's whole writable layer. On the 27 GB
 * layer in the captured incident that is expensive, and the monitor was paying
 * it once per session per 30-second poll for no gain: the number is only ever
 * *reported* at completion. Completion uses the latest available sample.
 */
export const DOCKER_FILESYSTEM_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
/**
 * Whether the writable-layer size should be measured on this poll.
 *
 * @param {Object} sessionInfo
 * @param {Object} [options]
 * @param {boolean} [options.stillRunning] - The session is still executing
 * @param {number} [options.now] - Epoch ms (injectable for tests)
 * @param {number} [options.intervalMs]
 * @returns {boolean}
 */
export function shouldRefreshDockerFilesystemSize(sessionInfo, { stillRunning = true, now = Date.now(), intervalMs = DOCKER_FILESYSTEM_REFRESH_INTERVAL_MS } = {}) {
  if (sessionInfo?.isolationBackend !== 'docker') return false;
  if (!stillRunning) return false;
  // A configured disk limit is an enforcement control, not just a completion
  // diagnostic, so measure it on every monitor tick (30 seconds by default).
  if (Number.isFinite(sessionInfo?.containerResourceLimits?.diskBytes)) return true;
  const observedAt = Date.parse(sessionInfo?.containerFilesystemLastObservedAt || '');
  if (!Number.isFinite(observedAt)) return true;
  return now - observedAt >= intervalMs;
}

async function getDockerContainerFilesystemSizeForSession(sessionName, sessionInfo, { verbose = false, sizeProvider = null, getIsolationRunner }) {
  if (sessionInfo?.isolationBackend !== 'docker') return null;
  const containerName = sessionInfo.observedContainerId || sessionInfo.containerName || sessionInfo.dockerContainerName || sessionInfo.sessionId || sessionName;
  if (!containerName) return null;
  try {
    if (typeof sizeProvider === 'function') {
      const bytes = await sizeProvider(containerName, { sessionName, sessionInfo, verbose });
      return Number.isFinite(bytes) ? bytes : null;
    }
    const runner = await getIsolationRunner();
    if (typeof runner.getDockerContainerWritableLayerSize !== 'function') return null;
    return await runner.getDockerContainerWritableLayerSize(containerName, verbose);
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] Could not inspect docker filesystem size for ${containerName}: ${error?.message || error}`);
    }
    return null;
  }
}

export async function refreshDockerContainerFilesystemSizeForSession(sessionName, sessionInfo, { verbose = false, sizeProvider = null, getIsolationRunner, activeSessions, persistSessionSnapshot }) {
  const { observedContainerId, executionUuid } = sessionInfo;
  const name = () => sessionInfo.dockerContainerName || sessionInfo.containerName || sessionInfo.sessionId || sessionName;
  const containerName = name();
  const quota = Number.isFinite(sessionInfo.containerResourceLimits?.diskBytes);
  const sample = await boundedProbe(
    'layer size',
    async () => {
      if (quota && !sizeProvider) return measureQuotaLayer({ containerName, executionUuid, observedContainerId });
      return { bytes: await getDockerContainerFilesystemSizeForSession(sessionName, sessionInfo, { verbose, sizeProvider, getIsolationRunner }) };
    },
    AbortSignal.timeout(5500),
    sessionName
  ).catch(() => null);
  if (activeSessions.get(sessionName) !== sessionInfo || name() !== containerName || sessionInfo.observedContainerId !== observedContainerId || sessionInfo.executionUuid !== executionUuid) return null;
  if (quota && !sample) {
    console.warn(`[session-monitor] Could not verify Docker quota for ${sessionName}, retrying on next poll`);
    return null;
  }
  if (sample?.id) sessionInfo.observedContainerId = sample.id;
  const bytes = sample?.bytes;
  if (!Number.isFinite(bytes)) return null;
  sessionInfo.containerFilesystemLastBytes = bytes;
  sessionInfo.containerFilesystemLastObservedAt = new Date().toISOString();
  persistSessionSnapshot(sessionName, sessionInfo);
  return bytes;
}
export function getLastKnownDockerContainerFilesystemSize(sessionInfo) {
  return Number.isFinite(sessionInfo?.containerFilesystemLastBytes) ? sessionInfo.containerFilesystemLastBytes : null;
}
