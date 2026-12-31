// Only a retained task may reopen its own journal. A new /fix request always
// gets a fresh id, even with byte-identical arguments in the same container.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { matchesTaskLink, taskLink } from '../../sessions/task-target.mjs';
import { isPlausibleSessionId, stripResumeFlag } from '../../sessions/resume.mjs';

export async function openFixCheckpoint(args, { env = process.env, home = homedir(), log = console.log } = {}) {
  const parent = env.HIVE_MIND_PARENT_SESSION_ID;
  const restore = env.HIVE_MIND_FIX_RESTORE ? JSON.parse(env.HIVE_MIND_FIX_RESTORE) : null;
  if (!restore && !parent) return null;
  const id = restore?.id ?? randomUUID();
  if (!parent || !/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid retained /fix task identity.');
  const dir = join(home, '.hive-mind', 'fix', id);
  const file = join(dir, 'progress.json');
  const owner = createHash('sha256')
    .update(JSON.stringify([parent, args]))
    .digest('hex');
  const state = restore ? JSON.parse(await readFile(file, 'utf8')) : { owner };
  if (state.owner !== owner) throw new Error('Cannot resume /fix with a different task or settings.');
  async function save() {
    try {
      const tmp = join(dir, randomUUID());
      await writeFile(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx', flush: true });
      await rename(tmp, file);
    } catch (error) {
      error.fixCheckpointBlocked = true;
      throw error;
    }
  }
  if (!restore) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await save();
  }
  const mark = () => log('[HIVE-MIND FIX CHECKPOINT] ' + id + ' ' + (state.pass?.handoff || '-') + ' ' + (state.pass?.issue?.url || '-'));
  if (!restore) mark();
  return { id, state, save, mark, restore, dir, clear: () => rm(dir, { recursive: true, force: true }) };
}

export function resumeFixArgs(args, pass, restore, repository) {
  if (!pass.handoff) return args;
  if (restore?.handoff !== pass.handoff || !isPlausibleSessionId(restore.session) || !restore.workspace?.startsWith('/')) throw new Error('Cannot verify solve acknowledgement, workspace and tool session. Retaining /fix checkpoint.');
  const url = restore.pull || pass.issue.url;
  if (taskLink(url)?.type !== (restore.pull ? 'pull' : 'issue') || !matchesTaskLink(repository.url, { url })) throw new Error('Unexpected /fix recovery target.');
  return [url, ...stripResumeFlag(args.slice(1)).filter((arg, i, all) => arg !== '--working-directory' && all[i - 1] !== '--working-directory' && !arg.startsWith('--working-directory=')), '--working-directory', restore.workspace, '--resume', restore.session];
}

export async function solveReceipt(dir, handoff) {
  if (!dir || !handoff) return null;
  try {
    const value = await readFile(join(dir, handoff), 'utf8');
    return /^\d+$/.test(value) ? Number(value) : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
