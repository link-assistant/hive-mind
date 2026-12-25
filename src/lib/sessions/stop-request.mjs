import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveBotStateDir } from './store.mjs';

export function stopGraceSeconds(value = process.env.HIVE_MIND_STOP_TIMEOUT_SECONDS) {
  return /^\d+$/.test(value) ? Math.min(Number(value), 10) : 3;
}

// The manager and the running bot must never race to rewrite sessions.json.
function requestFile(id) {
  if (!/^[\w.-]+$/.test(id)) throw new Error('Invalid stop target');
  return join(resolveBotStateDir(), `stop-${id}.json`);
}
export async function requestLaunchStop(id, force, timeoutSeconds) {
  await mkdir(resolveBotStateDir(), { recursive: true, mode: 0o700 });
  await writeFile(requestFile(id), JSON.stringify({ force, timeoutSeconds }), { mode: 0o600 });
}
export async function pendingLaunchStop(id) {
  try {
    return JSON.parse(await readFile(requestFile(id), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
export const clearLaunchStop = id => rm(requestFile(id), { force: true });
