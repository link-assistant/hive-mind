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
