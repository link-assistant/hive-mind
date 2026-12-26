import { getCommandStreamDollar } from '../../cli/start-command-cli.mjs';
import { probeCommand } from '../../runtime/probe-deadline.mjs';
const DOCKER_CLI_TIMEOUT_MS = 5000;
/**
 * Check whether the Docker container backing a native `$ --isolated docker`
 * session is still running.
 *
 * start-command names the container after the `--session` value, so the
 * (possibly nested) Docker daemon can be queried directly. This is the
 * native-Docker analogue of the `screen -ls` fallback: it is consulted only
 * when `$ --status` has no usable record. The bot runs inside a Docker-in-
 * Docker container, so `docker` here talks to the same nested daemon that
 * start-command launched the task container on. See issue #1914.
 *
 * @param {string} containerName - Container name (the session UUID)
 * @param {boolean} [verbose] - Enable verbose logging
 * @returns {Promise<boolean>} True if the container exists and is running
 */
export async function listRunningDockerNames() {
  const $ = await getCommandStreamDollar();
  const result = await probeCommand($, { mirror: false, signal: AbortSignal.timeout(DOCKER_CLI_TIMEOUT_MS) })`docker ps --format ${'{{.Names}}'}`;
  return result.code === 0 ? result.stdout.toString().trim().split(/\s+/).filter(Boolean) : null;
}
export async function checkDockerContainerRunning(containerName, verbose = false) {
  try {
    const $ = await getCommandStreamDollar();
    const result = await probeCommand($, { mirror: false, signal: AbortSignal.timeout(DOCKER_CLI_TIMEOUT_MS) })`docker inspect -f ${'{{.State.Running}}'} ${containerName}`;
    const running = (result.stdout?.toString() || '').trim() === 'true';
    if (verbose) {
      console.log(`[VERBOSE] isolation-runner: docker inspect for '${containerName}': ${running ? 'running' : 'not running'}`);
    }
    return running;
  } catch {
    // `docker inspect` exits non-zero when no such container exists.
    return false;
  }
}
/**
 * Check whether the Docker container backing a session still exists at all —
 * running or stopped.
 *
 * Issue #2189 requirement R2: a killed session should be re-entered rather than
 * restarted from scratch, and `$ --resume` can only do that while the container
 * is still there. `checkDockerContainerRunning` answers a different question (a
 * stopped container is "not running" but is exactly the one worth resuming), so
 * the state is read instead of the running flag.
 *
 * @param {string} containerName - Container name (the session UUID)
 * @param {boolean} [verbose] - Enable verbose logging
 * @returns {Promise<boolean>} True when `docker inspect` finds the container
 */
export async function checkDockerContainerExists(containerName, verbose = false) {
  if (!containerName) return false;
  try {
    const $ = await getCommandStreamDollar();
    const result = await probeCommand($, { mirror: false, signal: AbortSignal.timeout(DOCKER_CLI_TIMEOUT_MS) })`docker inspect -f ${'{{.State.Status}}'} ${containerName}`;
    const code = Number.isFinite(result.code) ? result.code : 0;
    const state = (result.stdout?.toString() || '').trim();
    const exists = code === 0 && state !== '';
    if (verbose) {
      console.log(`[VERBOSE] isolation-runner: docker inspect state for '${containerName}': ${exists ? state : 'no such container'}`);
    }
    return exists;
  } catch {
    // `docker inspect` exits non-zero when no such container exists.
    return false;
  }
}
export function parseDockerContainerWritableLayerSizeOutput(output) {
  const text = String(output || '').trim();
  if (!text) return null;
  const bytes = Number.parseInt(text.split(/\s+/)[0], 10);
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
}
/**
 * Best-effort size of a Docker task container's writable layer.
 *
 * `docker inspect --size` exposes `.SizeRw`, which excludes the image's base
 * layers and counts only filesystem data created or changed by this container.
 * That is the closest Docker-native representation of per-task disk usage.
 *
 * @param {string} containerName - Container name (the session UUID)
 * @param {boolean} [verbose] - Enable verbose logging
 * @returns {Promise<number|null>} Writable layer bytes, or null when unavailable.
 */
export async function getDockerContainerWritableLayerSize(containerName, verbose = false) {
  if (!containerName) return null;
  try {
    const $ = await getCommandStreamDollar();
    const result = await probeCommand($, { mirror: false, signal: AbortSignal.timeout(DOCKER_CLI_TIMEOUT_MS) })`docker inspect --size -f ${'{{.SizeRw}}'} ${containerName}`;
    const bytes = parseDockerContainerWritableLayerSizeOutput(result.stdout?.toString() || '');
    if (verbose) {
      const label = bytes === null ? 'unknown' : `${bytes} bytes`;
      console.log(`[VERBOSE] isolation-runner: docker writable layer size for '${containerName}': ${label}`);
    }
    return bytes;
  } catch (error) {
    if (verbose) {
      const stderr = error?.stderr?.toString?.().trim();
      console.log(`[VERBOSE] isolation-runner: could not inspect writable layer size for '${containerName}': ${stderr || error?.message || error}`);
    }
    return null;
  }
}
