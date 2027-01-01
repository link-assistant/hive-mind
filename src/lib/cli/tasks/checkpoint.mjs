// Private retained-container journal. An interrupted provider request has an
// unknown outcome. Only a durable result can advance to the next phase.
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readRecord, writeEvidence } from '../../../recovery/evidence-file.mjs';
import { taskUuidPattern } from './launch-failure.mjs';

const maxBytes = 2 * 1024 ** 2;
export async function openTaskCheckpoint(args, { env = process.env, home = homedir(), log = console.log } = {}) {
  const { HIVE_MIND_PARENT_SESSION_ID: parent, START_EXECUTION_ID: execution, HIVE_MIND_TASK_RESTORE: restore } = env;
  if (!taskUuidPattern.test(parent) || !taskUuidPattern.test(execution)) {
    if (restore) throw new Error('Cannot verify retained task identity.');
    return null;
  }
  const id = restore || randomUUID();
  if (!taskUuidPattern.test(id)) throw new Error('Invalid task checkpoint.');
  const directory = join(home, '.hive-mind', 'tasks');
  const name = id + '.json';
  const owner = createHash('sha256')
    .update(JSON.stringify([parent, execution, args]))
    .digest('hex');
  const state = restore ? await readRecord(join(directory, name), { maxBytes }) : { owner, results: {} };
  if (state?.owner !== owner || !state.results || state.complete || state.pending) throw new Error('Check the original task, arguments and pending provider request before resuming.');
  async function save(exclusive = false) {
    if (Buffer.byteLength(JSON.stringify(state)) >= maxBytes) throw new Error('Task checkpoint too large. Retain the original task and verify the provider result.');
    await writeEvidence(directory, name, state, { exclusive });
    await log('[HIVE-MIND TASK CHECKPOINT] ' + execution + ' ' + id + ' ' + (state.complete ? 'complete' : state.pending ? 'pending' : 'ready'));
  }
  if (!restore) await save(true);
  return {
    state,
    save,
    async step(key, operation) {
      if (Object.hasOwn(state.results, key)) return state.results[key];
      state.pending = key;
      await save();
      const result = await operation();
      state.results[key] = result;
      delete state.pending;
      await save();
      return result;
    },
    async finish() {
      state.complete = true;
      delete state.results;
      delete state.split;
      await save();
    },
  };
}
