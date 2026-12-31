import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { taskUuidPattern } from '../lib/cli/tasks/launch-failure.mjs';
import { resolveBotStateDir } from '../lib/sessions/store.mjs';
import { inspect } from '../pressure/docker.mjs';
import { readRecord, writeEvidence } from './evidence-file.mjs';

const run = promisify(execFile);
const directory = () => join(resolveBotStateDir(), 'manager-resume');

async function identify(execution) {
  const { stdout } = await run('docker', ['ps', '-a', '--no-trunc', '--filter', 'label=start-command.uuid=' + execution, '--format', '{{.ID}} {{.Names}}'], { timeout: 3000, maxBuffer: 4096 });
  const match = /^([a-f0-9]{64}) ([a-zA-Z0-9_.-]+)$/.exec(stdout.trim());
  if (!match && stdout.trim()) throw new Error('Ambiguous Docker execution identity');
  if (!match) return null;
  const task = { containerId: match[1], name: match[2], execution };
  return { ...task, ...(await inspect(task)) };
}

// Save the old generation before handing off to the launcher. A lost CLI
// response then requires observation, never a second command.
export async function recordManagerResume(execution, { probe = identify, save = writeEvidence, now = Date.now, root = directory() } = {}) {
  if (!taskUuidPattern.test(execution)) return;
  const before = await probe(execution);
  if (before?.state !== 'exited') return;
  await save(root, execution + '.json', { ...before, at: now() });
}

export async function managerResume(info, { read = readRecord, probe = inspect, now = Date.now } = {}) {
  const execution = info.executionUuid;
  if (!taskUuidPattern.test(execution) || info.retainedForResume !== true || info.stopPending || info.stopRequestedByUser || info.stopDeliveredAt || info.paused || info.pausedBy || info.explicitResumePending) return null;
  const receipt = await read(join(directory(), execution + '.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!receipt || receipt.execution !== execution || receipt.containerId !== info.observedContainerId || receipt.name !== (info.dockerContainerName || info.containerName || info.sessionId) || receipt.state !== 'exited' || !(receipt.at >= new Date(info.startTime).getTime()) || receipt.at > now()) return null;
  const current = await probe({ execution, containerId: receipt.containerId, name: receipt.name });
  if (current.state !== 'running' || !(Date.parse(current.started) > Date.parse(receipt.started)) || Date.parse(current.started) < receipt.at) return null;
  return { ...receipt, started: current.started };
}

// A response can be lost after Docker starts a task. Neither a PID lock
// expiring nor a bot restart authorizes a second send for that generation.
export async function resumeGeneration({ execution, containerId, name, manager = false }, launch, { probe = identify, root = directory(), now = Date.now } = {}) {
  if (!taskUuidPattern.test(execution)) return launch();
  const before = await probe(execution);
  if (!before && manager) return launch(); // No labelled Docker execution (other backends).
  if (!before || before.execution !== execution || !/^[a-f0-9]{64}$/.test(before.containerId) || (containerId && containerId !== before.containerId) || (name && name !== before.name) || !(Date.parse(before.started) > 0)) throw new Error('Cannot verify the original Docker task identity');
  if (before.state !== 'exited') throw new Error('Only a verified exited task can be restarted');
  const attempts = join(root, 'attempts');
  const key = before.containerId + '-' + Date.parse(before.started);
  const request = { ...before, manager, at: now() };
  try {
    await writeEvidence(attempts, key + '.json', request, { exclusive: true });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Recovery already requested for this Docker generation. Verify the launcher and worker before retrying.', { cause: error });
    throw error;
  }
  let outcome = 'unconfirmed';
  try {
    const current = await probe(execution);
    if (!current || ['name', 'execution', 'containerId', 'started', 'state'].some(field => current[field] !== before[field])) throw new Error('Docker identity changed while claiming recovery');
    if (manager) await recordManagerResume(execution, { probe: async () => before, now: () => request.at, root });
    const result = await launch();
    if (result?.success) outcome = 'accepted';
    return result;
  } finally {
    // Keep the exclusive claim even if writing its outcome fails.
    await writeEvidence(attempts, key + '.outcome.json', { execution, outcome, at: now() }).catch(() => console.warn('[recovery] Could not save restart response for', execution));
  }
}
