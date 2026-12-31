import { inspectDockerContainerState } from '../container-control.mjs';
import { getCommandStreamDollar } from '../../cli/start-command-cli.mjs';
import { probeCommand } from '../../runtime/probe-deadline.mjs';
const DOCKER_CLI_TIMEOUT_MS = 5000;
export async function listRunningDockerNames() {
  const $ = await getCommandStreamDollar();
  const result = await probeCommand($, { mirror: false, signal: AbortSignal.timeout(DOCKER_CLI_TIMEOUT_MS) })`docker ps --format ${'{{.Names}}'}`;
  return result.code === 0 ? result.stdout.toString().trim().split(/\s+/).filter(Boolean) : null;
}
// Unknown liveness must not count as evidence of an exit. A paused
// container is still owned by its current execution.
export async function checkDockerContainerRunning(containerName, verbose = false) {
  const state = await inspectDockerContainerState(containerName, verbose);
  if (['running', 'paused', 'restarting'].includes(state)) return true;
  return ['exited', 'dead', 'removed'].includes(state) ? false : null;
}

export async function checkDockerContainerExists(containerName, verbose = false) {
  const state = await inspectDockerContainerState(containerName, verbose);
  return state == null ? null : state !== 'removed';
}

export function parseDockerContainerWritableLayerSizeOutput(output) {
  const text = String(output || '').trim();
  if (!/^\d+$/.test(text)) return null;
  const bytes = Number(text);
  return Number.isSafeInteger(bytes) ? bytes : null;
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
    if (result.code !== 0) return null;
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

// Ask only for attribution fields. Environment, command lines and other labels
// can contain private data. JSON escapes delimiters in arbitrary label values.
export async function listDockerWork() {
  const $ = await getCommandStreamDollar();
  const fields = ['.ID', '.Names', '.State', '(.Label "start-command.root-session")', '(.Label "start-command.uuid")', '(.Label "hive-mind.tool")'];
  const format = '[' + fields.map(field => '{{json ' + field + '}}').join(',') + ']';
  const result = await probeCommand($, { mirror: false, signal: AbortSignal.timeout(DOCKER_CLI_TIMEOUT_MS) })`docker ps --no-trunc --format ${format}`;
  if (result.code !== 0) throw new Error('Docker task inventory unavailable');
  return result.stdout
    .toString()
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => {
      const [id, name, state, root, uuid, tool] = JSON.parse(line);
      if (!/^[a-f0-9]{64}$/.test(id) || !name || !state) throw new Error('Incomplete Docker task inventory');
      return { id, name, state, root, uuid, tool };
    });
}
