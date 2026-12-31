import { createHash, randomUUID } from 'node:crypto';
import { readRecord, writeEvidence } from './evidence-file.mjs';
import { basename, dirname, join } from 'node:path';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';
import { solveLockDirectory } from './ownership.mjs';

export const fingerprint = text => createHash('sha256').update(text).digest('hex');

// Old writers did not terminate the JSON with a newline. They still used
// atomic rename. Reject partial or unexpected fields before restoring a
// baseline, which is spread over the live checkout and PR context.
const validRevision = value => typeof value === 'string' && /^[a-zA-Z0-9]{1,64}$/.test(value);
function validRecord(saved) {
  const original = saved?.original;
  return saved?.version === 1 && original && Object.keys(original).every(key => ['head', 'status', 'upstream', 'wasReady', 'startedAt'].includes(key)) && validRevision(original.head) && (original.upstream === null || validRevision(original.upstream)) && typeof original.status === 'string' && /^[a-f0-9]{64}$/.test(original.status) && typeof original.wasReady === 'boolean' && typeof original.startedAt === 'string' && Number.isFinite(Date.parse(original.startedAt)) && ['active', 'unknown', 'notified'].every(key => saved[key] === undefined || typeof saved[key] === 'boolean') && [undefined, 'commit', 'push', 'working_tree', 'pr_metadata', 'comment'].includes(saved.evidence);
}

// The solve lock serializes writers, including a replacement container. Keep
// evidence off the checkout and never persist PR text, filenames or arguments.
export async function openRunChanges({ owner, repo, prNumber, issueNumber, env = process.env }) {
  const parent = env.HIVE_MIND_PARENT_SESSION_ID?.replace(/(?:-resume-\d+)+$/, '');
  const id = env.HIVE_MIND_SOLVE_RUN || env.HIVE_MIND_SOLVE_ROOT || parent || randomUUID();
  const directory = join(env.HIVE_MIND_SOLVE_LOCKS || solveLockDirectory(), 'runs');
  const key = fingerprint(JSON.stringify([id, (owner + '/' + repo).toLowerCase(), prNumber ? 'pr' + prNumber : 'issue' + issueNumber]));
  const file = join(directory, key + '.json');
  const run = { id, file, state: {} };
  try {
    await prepareStorageDirectory(directory);
    const saved = await readRecord(file, { legacy: true });
    if (!validRecord(saved)) throw new Error('Invalid run evidence');
    run.state = saved;
    // A kill between the start and end snapshots leaves a gap. A surviving
    // commit still proves progress, but absence of evidence proves nothing.
    if (saved.active) saved.unknown = true;
  } catch (error) {
    if (error.code !== 'ENOENT' || env.HIVE_MIND_SOLVE_RUN || env.HIVE_MIND_KILL_RECOVERY || parent !== env.HIVE_MIND_PARENT_SESSION_ID) run.state.unknown = true;
  }
  return run;
}

export async function saveRunChanges(run, log) {
  try {
    await writeEvidence(dirname(run.file), basename(run.file), { ...run.state, version: 1 });
  } catch {
    run.state.unknown = true;
    await log('Could not persist session change evidence', { verbose: true });
  }
}
