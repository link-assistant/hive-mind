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
  if (!match) return null;
  const task = { containerId: match[1], name: match[2], execution };
  return { ...task, ...(await inspect(task)) };
}

// Save the old generation before handing off to the launcher. A lost CLI
// response then requires observation, never a second command.
export async function recordManagerResume(execution, { probe = identify, save = writeEvidence, now = Date.now } = {}) {
  if (!taskUuidPattern.test(execution)) return;
  const before = await probe(execution);
  if (before?.state !== 'exited') return;
  await save(directory(), execution + '.json', { ...before, at: now() });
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
