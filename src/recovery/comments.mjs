import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { taskUuidPattern } from '../lib/cli/tasks/launch-failure.mjs';
import { isPlausibleSessionId } from '../lib/sessions/resume.mjs';
import { readRecord, writeEvidence } from './evidence-file.mjs';

// start-command refreshes START_ATTEMPT on Docker command handoff. A plain
// --resume in a new execution still starts its own work session.
export function retainedThread(argv, env = process.env) {
  const parent = env.HIVE_MIND_PARENT_SESSION_ID;
  const attempt = Number(env.START_ATTEMPT);
  return Boolean(taskUuidPattern.test(parent) && taskUuidPattern.test(env.START_EXECUTION_ID) && (env.START_SESSION_NAME || '').replace(/(?:-resume-\d+)+$/, '') === parent && Number.isSafeInteger(attempt) && attempt > 1 && isPlausibleSessionId(argv?.resume));
}

// Keep only a digest, timestamp and comment ID in the private task home. A child of
// /fix --all has a stable handoff per pass, even on a repeated repository.
export async function claimSummary(host, path, body, at, env = process.env) {
  const parent = env.HIVE_MIND_PARENT_SESSION_ID;
  const execution = env.START_EXECUTION_ID;
  if (!taskUuidPattern.test(parent) || !taskUuidPattern.test(execution)) return;
  const directory = join(homedir(), '.hive-mind', 'summary-receipts');
  const key = createHash('sha256')
    .update(JSON.stringify([parent, execution, env.HIVE_MIND_FIX_RECEIPT, host, path, body]))
    .digest('hex');
  const name = key + '.json';
  const record = { key, at };
  let prior;
  try {
    await writeEvidence(directory, name, record, { exclusive: true });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    prior = await readRecord(join(directory, name));
    if (prior?.key !== key || !Number.isSafeInteger(prior.at) || prior.at <= 0 || prior.at > at) throw new Error('Invalid summary claim', { cause: error });
  }
  return {
    prior,
    confirm: commentId => writeEvidence(directory, name, { ...(prior || record), commentId }).catch(() => console.warn('[recovery] Summary acknowledgement could not be saved. Keep the original claim.')),
  };
}
