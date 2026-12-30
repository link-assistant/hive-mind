import { withWorkerCheckpoint } from './worker-checkpoint.mjs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const helper = fileURLToPath(new URL('./cleanup-workers.py', import.meta.url));

async function cleanupWorkers(id, tool, log) {
  let message = 'Worker cleanup unavailable without Linux procfs.';
  let verbose = false;
  if (process.platform === 'linux') {
    try {
      const { stdout } = await run('python3', ['-I', helper], { env: { PATH: process.env.PATH, HIVE_CLEANUP_OWNER: id }, timeout: 5000, maxBuffer: 16384 });
      const { term, forced, remaining, denied } = JSON.parse(stdout);
      if (![term, forced, remaining, denied].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Invalid cleanup response');
      if (!term && !remaining && !denied) return;
      verbose = !remaining && !denied && !forced;
      message = `${tool} cleanup: ${term} remaining workers, ${forced} forced exits requested, ${remaining} still visible, ${denied} inaccessible.${verbose ? '' : ' Check task processes before resuming.'}`;
    } catch (error) {
      message = `${tool} worker cleanup unverified (${error.killed ? 'deadline' : error.code || 'invalid response'}). Check Python 3, Linux pidfd support and worker ownership.`;
    }
  }
  try {
    if (log) await log(message, { verbose });
    else if (!verbose) console.warn(message);
  } catch {
    console.warn('Worker cleanup log failed.', message);
  }
}

export async function runAutonomousTask(tool, params, execute) {
  const id = randomUUID();
  const taskEnv = {
    HIVE_MIND_TASK_OWNER: id,
    PAGER: 'cat',
    GIT_PAGER: 'cat',
    GH_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    GH_PROMPT_DISABLED: '1',
    ...(tool === 'claude' ? { DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1' } : {}),
    ...(tool === 'opencode' ? { OPENCODE_DISABLE_AUTOUPDATE: 'true' } : {}),
  };
  try {
    return await withWorkerCheckpoint(params, () => execute(params, taskEnv));
  } finally {
    await cleanupWorkers(id, tool, params.log);
  }
}
