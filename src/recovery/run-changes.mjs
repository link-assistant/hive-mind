import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';
import { solveLockDirectory } from './ownership.mjs';

export const fingerprint = text => createHash('sha256').update(text).digest('hex');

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
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (saved.version !== 1 || !saved.original?.startedAt || !Number.isFinite(Date.parse(saved.original.startedAt))) throw new Error('Invalid run evidence');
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
  const temporary = run.file + '.' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify({ ...run.state, version: 1 }), { mode: 0o600, flag: 'wx' });
    await rename(temporary, run.file);
  } catch {
    run.state.unknown = true;
    await log('Could not persist session change evidence', { verbose: true });
  }
}
