import { rename, rm } from 'node:fs/promises';
import { readRecord, writeEvidence } from '../../recovery/evidence-file.mjs';
import { join, resolve } from 'node:path';
import { resolveBotStateDir } from './store.mjs';

export function stopGraceSeconds(value = process.env.HIVE_MIND_STOP_TIMEOUT_SECONDS) {
  return /^\d+$/.test(value) ? Math.min(Number(value), 60) : 3;
}

// The manager and the running bot must never race to rewrite sessions.json.
function requestName(id, claimed = false) {
  if (!/^[\w.-]+$/.test(id)) throw new Error('Invalid stop target');
  return `${claimed ? 'delivering-' : ''}stop-${id}.json`;
}
const requestFile = (id, claimed) => join(resolveBotStateDir(), requestName(id, claimed));

function validate(request) {
  const seconds = request?.timeoutSeconds;
  if (typeof request?.force !== 'boolean' || (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 0 || seconds > 60))) throw new Error('Invalid stop request');
  const { executionUuid, containerId, container, startedAt, dispatchedAt, resumeCount } = request;
  if (resumeCount !== undefined && (!Number.isSafeInteger(resumeCount) || resumeCount < 0)) throw new Error('Invalid stop attempt');
  if (executionUuid && (!/^[a-f0-9-]{36}$/i.test(executionUuid) || !/^[\w.-]+$/.test(container) || (containerId && !/^[a-f0-9]{64}$/.test(containerId)))) throw new Error('Invalid stop identity');
  return { force: request.force, timeoutSeconds: seconds, ...(executionUuid && { executionUuid, containerId, container, startedAt, dispatchedAt, ...(resumeCount !== undefined && { resumeCount }) }) };
}
export async function requestLaunchStop(id, force, timeoutSeconds, identity) {
  await writeEvidence(resolve(resolveBotStateDir()), requestName(id), validate({ ...identity, force, timeoutSeconds }));
}
async function readStop(path) {
  try {
    return validate(await readRecord(path, { legacy: true }));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
export async function pendingLaunchStop(id) {
  return (await readStop(requestFile(id))) ?? readStop(requestFile(id, true));
}

// The bot owns the delivery file. A manager can write a new request while
// the runner is stopping. Acknowledging the old one must not erase the new one.
export async function claimLaunchStop(id) {
  const active = requestFile(id, true);
  const previous = await readStop(active);
  if (previous) return previous;
  const pending = requestFile(id);
  if (!(await readStop(pending))) return null;
  await rename(pending, active);
  return readStop(active);
}
export const clearLaunchStop = id => rm(requestFile(id, true), { force: true });
