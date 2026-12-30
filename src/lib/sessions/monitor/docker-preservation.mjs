import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const docker = promisify(execFile);
// Concurrent layer walks can exhaust the daemon even when the CLI limits
// stdout (#2892). Keep competing workspaces for later inspection.
let inspectingLayer = false;
const format = ['.Id', '.Name', '.State.Status', '.State.ExitCode', '.State.StartedAt', '.State.FinishedAt', '(index .Config.Labels "start-command.uuid")', '(index .Config.Labels "start-command.session")', '.Config.Image'].map(field => '{{json ' + field + '}}').join(',');

// Do not start a stopped workspace or run its Git hooks. An unchanged
// writable layer cannot contain new edits or local commits. Any change,
// including .git-only changes, requires the manager's verified backup.
export async function verifyDisposableLayer({ sessionInfo, statusResult, exitCode, run = docker, verbose }) {
  const name = sessionInfo.dockerContainerName || sessionInfo.sessionId;
  const id = statusResult?.processIds?.containerId;
  const uuid = sessionInfo.executionUuid;
  if (!name || !uuid || (sessionInfo.observedContainerId && sessionInfo.observedContainerId !== id) || uuid !== statusResult?.uuid || !/^[a-f0-9]{64}$/u.test(id) || statusResult.dockerState !== 'exited' || statusResult.exitCode !== exitCode || statusResult.unobservedExit || statusResult.containerRemoved) return;
  if (!statusResult.endTime) return;
  return verifyStoppedLayer({ id, name, uuid, exitCode, endTime: statusResult.endTime, run, verbose });
}

function confirmed(result) {
  return typeof result?.stdout === 'string' && !result.stderr && !result.signal && (result.code === undefined || result.code === 0);
}

export async function verifyStoppedLayer({ id, name, uuid, exitCode, endTime, run = docker, verbose }) {
  if (!name || !uuid || !/^[a-f0-9]{64}$/u.test(id) || !Number.isSafeInteger(exitCode) || exitCode < 0) return;
  const options = { timeout: 5000, maxBuffer: 65536 };
  const inspect = async () => {
    const result = await run('docker', ['container', 'inspect', '--format', '[' + format + ']', '--', id], options);
    if (!confirmed(result)) return;
    const { stdout } = result;
    const [actual, container, state, code, started, finished, execution, session, image] = JSON.parse(stdout);
    if (actual !== id || container !== '/' + name || state !== 'exited' || code !== exitCode || execution !== uuid || session !== name || !image || image.includes('start-command-resume/')) return;
    if (!(Date.parse(started) <= Date.parse(finished)) || (endTime !== undefined && Date.parse(finished) !== Date.parse(endTime))) return;
    return stdout;
  };
  try {
    const generation = await inspect();
    if (!generation) return;
    const current = () => unchangedDockerLayer(id, run, async () => (await inspect()) === generation);
    if (await current()) return { id, name, uuid, exitCode, current };
  } catch (error) {
    if (verbose) console.warn('[session-monitor] Docker preservation check unavailable', error.code || error.name);
  }
}

export async function unchangedDockerLayer(id, run, revalidate) {
  if (inspectingLayer) return false;
  inspectingLayer = true;
  try {
    const result = await run('docker', ['container', 'diff', '--', id], { timeout: 5000, maxBuffer: 65536 });
    return confirmed(result) && result.stdout === '' && (await revalidate());
  } finally {
    inspectingLayer = false;
  }
}
