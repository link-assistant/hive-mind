import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { taskUuidPattern } from '../lib/cli/tasks/launch-failure.mjs';
import { createSessionStore, resolveBotStateDir } from '../lib/sessions/store.mjs';
import { pendingLaunchStop } from '../lib/sessions/stop-request.mjs';
import { attemptKey } from '../lib/sessions/terminal-ledger.mjs';
import { readExecutionStore } from '../hive-manager/task/lib/read-execution-store.mjs';
import { inspect } from '../pressure/docker.mjs';
import { readRecord, writeEvidence } from './evidence-file.mjs';

const run = promisify(execFile);
const directory = () => join(resolveBotStateDir(), 'manager-resume');

async function savedTarget(target) {
  const sessions = await createSessionStore().load({ strict: true });
  const matches = sessions.filter(({ sessionName, sessionInfo: info }) => [sessionName, info.sessionId, info.executionUuid, info.dockerContainerName].includes(target));
  if (matches.length > 1) throw new Error('Ambiguous recovery identity. Inspect tasks status before resuming.');
  return matches[0];
}

// Resolve bot aliases before capacity admission. The selected UUID must also
// be the one passed to the launcher.
export async function managerExecution(target) {
  if (!target) return target;
  const entry = await savedTarget(target);
  if (entry) {
    if (!taskUuidPattern.test(entry.sessionInfo.executionUuid || '')) throw new Error('Unconfirmed execution identity. Inspect tasks recover-queue.');
    return entry.sessionInfo.executionUuid;
  }
  if (taskUuidPattern.test(target)) return target;
  const matches = (await readExecutionStore({ allowMissing: true })).filter(task => [task.alias, task.options?.sessionName, task.sessionName].includes(target));
  if (!matches.length) return target;
  if (matches.length !== 1 || !taskUuidPattern.test(matches[0].uuid || '')) throw new Error('Ambiguous launcher identity. Specify an execution UUID.');
  return matches[0].uuid;
}

async function verifyManagerTarget(execution, observed, expected) {
  const entry = await savedTarget(execution);
  const info = entry?.sessionInfo;
  if (expected && (!info || attemptKey(entry.sessionName, info) !== attemptKey(expected.sessionName, expected.sessionInfo))) throw new Error('Saved recovery identity changed');
  if (info && (info.launchPending || info.stopPending || info.stopRequestedByUser || info.stopDeliveredAt || info.paused || info.pausedBy || info.explicitResumePending)) throw new Error('Recovery held by an active control. Check tasks status and resolve the pending action.');
  if (info && info.executionUuid !== execution) throw new Error('Ambiguous recovery identity');
  if (!observed) {
    // A missing Docker container can trigger a fresh launcher invocation.
    // Only a positively identified non-Docker backend may use that path.
    let backend = info?.isolationBackend;
    if (!backend) {
      const records = (await readExecutionStore({ allowMissing: true })).filter(task => task.uuid === execution);
      if (records.length === 1 && !records[0].options?.stopRequestedAt) backend = records[0].options?.isolated;
    }
    if (!['screen', 'tmux'].includes(backend)) throw new Error('Cannot verify retained Docker identity. Check tasks status before recovery.');
  } else if (info && (info.isolationBackend !== 'docker' || info.observedContainerId !== observed.containerId || (info.dockerContainerName || info.containerName || info.sessionId || entry.sessionName) !== observed.name)) throw new Error('Saved Docker identity does not match the retained container');
  for (const key of new Set([execution, entry?.sessionName, info?.sessionId, observed?.name].filter(Boolean))) {
    if (await pendingLaunchStop(key)) throw new Error('Recovery held by a pending stop. Verify delivery before resuming.');
  }
  return entry;
}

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
  const saved = manager && (await verifyManagerTarget(execution, before));
  if (!before && manager) return launch();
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
    if (manager) {
      await verifyManagerTarget(execution, current, saved);
      await recordManagerResume(execution, { probe: async () => before, now: () => request.at, root });
    }
    const result = await launch();
    if (result?.success) outcome = 'accepted';
    return result;
  } finally {
    // Keep the exclusive claim even if writing its outcome fails.
    await writeEvidence(attempts, key + '.outcome.json', { execution, outcome, at: now() }).catch(() => console.warn('[recovery] Could not save restart response for', execution));
  }
}
