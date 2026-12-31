import { dockerContainerAbsent } from './receipt.mjs';
/**
 * Small Docker container-control helpers shared by task startup and monitoring.
 * Kept separate from the isolation runner so a resource-limit stop does not
 * need to load the complete runner and all of its task-launch dependencies.
 */
import { probeCommand } from '../runtime/probe-deadline.mjs';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { findStartCommandBinary, getCommandStreamDollar, START_COMMAND_MISSING_ERROR } from '../cli/start-command-cli.mjs';
import { TASK_PAUSE_MARKER } from '../cli/tasks/pause-marker.mjs';

const run = promisify(execFile);
const CONTROL_TIMEOUT_MS = 4_000;

export async function inspectDockerContainerState(containerName, verbose = false) {
  if (!containerName) return null;
  try {
    const { stdout } = await run('docker', ['inspect', '--type', 'container', '--format', '{{.State.Status}} {{.State.Paused}}', '--', containerName], { timeout: CONTROL_TIMEOUT_MS });
    const match = /^(created|running|paused|restarting|removing|exited|dead) (true|false)$/.exec(stdout.trim());
    if (!match) return null;
    const [, state, paused] = match;
    if (paused === 'true') return ['paused', 'running'].includes(state) ? 'paused' : null;
    return state === 'paused' ? null : state;
  } catch (error) {
    const diagnostic = error.stderr?.trim() || error.message;
    if (dockerContainerAbsent(containerName, error)) return 'removed';
    if (verbose) console.log(`[VERBOSE] Docker state unavailable for ${containerName}: ${diagnostic}`);
    return null;
  }
}

// Keep start-command's execution record and Docker state in sync.
async function controlDockerPause(verb, identifier, { requestedBy, reason, verbose = false } = {}) {
  const binary = await findStartCommandBinary();
  if (!binary) return { success: false, error: START_COMMAND_MISSING_ERROR };
  const args = [verb, identifier, '--output-format', 'json'];
  if (verb === '--pause') {
    if (requestedBy) args.push('--paused-by', requestedBy);
    if (reason) args.push('--pause-reason', reason);
  }
  try {
    const { stdout } = await run(binary, args, { timeout: CONTROL_TIMEOUT_MS });
    const result = JSON.parse(stdout);
    const pause = verb === '--pause';
    const statuses = pause ? ['paused', 'already-paused'] : ['unpaused', 'not-paused'];
    if (result?.success === false || result?.error || result?.backend !== 'docker' || result.action !== verb.slice(2) || result.identifier !== identifier || !result.uuid || !result.sessionName || ![result.uuid, result.sessionName].includes(identifier) || result.paused !== pause || result.dockerState !== (pause ? 'paused' : 'running') || !statuses.includes(result.status)) {
      return { success: false, error: 'The launcher did not confirm the requested Docker state. Check /status before retrying.' };
    }
    return { ...result, success: true };
  } catch (error) {
    const diagnostic = error.stderr?.trim() || error.message;
    if (verbose) console.log(`[VERBOSE] ${verb} ${identifier}: ${diagnostic}`);
    return { success: false, error: diagnostic };
  }
}

export const pauseDockerSession = (identifier, options) => controlDockerPause('--pause', identifier, options);
export const unpauseDockerSession = (identifier, options) => controlDockerPause('--unpause', identifier, options);

/** Copy the marker without executing inside a frozen container. */
async function writeDockerTaskStopMarker(containerName, contents) {
  const dir = await mkdtemp(join(tmpdir(), 'hive-mind-stop-'));
  try {
    const marker = join(dir, 'retain');
    await writeFile(marker, contents);
    await run('docker', ['cp', marker, `${containerName}:${TASK_PAUSE_MARKER}`], { timeout: CONTROL_TIMEOUT_MS });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const markDockerTaskForStop = containerName => writeDockerTaskStopMarker(containerName, '');
export const cancelDockerTaskStop = containerName => writeDockerTaskStopMarker(containerName, 'cancelled');

// Issue #3278: a hung daemon fails the kill instead of blocking the caller forever.
const DOCKER_KILL_TIMEOUT_MS = 5_000;

/** Stop a Docker task without removing it, preserving completion diagnostics. */
export async function killDockerContainer(containerName, verbose = false) {
  if (!containerName) return { success: false, output: '', error: 'missing container name' };
  try {
    const $ = await getCommandStreamDollar();
    const result = await probeCommand($, { mirror: false, signal: AbortSignal.timeout(DOCKER_KILL_TIMEOUT_MS) })`docker kill ${containerName}`;
    if (result.code !== 0 || result.signal || result.stdout?.toString().trim() !== containerName) return { success: false, error: result.stderr?.toString() || 'Docker kill unconfirmed' };
    if (verbose) console.log(`[VERBOSE] docker-container-control: docker kill '${containerName}' succeeded`);
    return { success: true, output: result.stdout?.toString() || result.stderr?.toString() || '', error: null };
  } catch (error) {
    const stderr = error?.stderr?.toString?.().trim() || '';
    if (verbose) console.log(`[VERBOSE] docker-container-control: docker kill '${containerName}' failed: ${stderr || error?.message || error}`);
    return { success: false, output: error?.stdout?.toString?.() || '', error: stderr || error?.message || String(error) };
  }
}
