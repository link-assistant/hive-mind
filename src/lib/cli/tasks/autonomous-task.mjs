import { withWorkerCheckpoint } from './worker-checkpoint.mjs';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

// A private marker survives setsid and reparenting. Never match workers by
// executable name, working directory or PPID alone on a shared solve host.
async function signalWorkers(marker, signal) {
  let found = 0;
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) <= 1 || Number(entry) === process.pid) continue;
    try {
      const env = await readFile('/proc/' + entry + '/environ', 'utf8');
      if (!env.split('\0').includes(marker)) continue;
      process.kill(Number(entry), signal);
      found++;
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return found;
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
    if (process.platform !== 'linux') {
      await params.log?.('Worker cleanup unavailable without Linux procfs.', { verbose: true });
    } else {
      try {
        const marker = 'HIVE_MIND_TASK_OWNER=' + id;
        const remaining = await signalWorkers(marker, 'SIGTERM');
        if (remaining) {
          await delay(250);
          const forced = await signalWorkers(marker, 'SIGKILL');
          await params.log?.(`${tool} cleanup: ${remaining} remaining workers, ${forced} forced exits`, { verbose: true });
        }
      } catch (error) {
        await params.log?.(`${tool} worker cleanup unavailable (${error.code})`, { verbose: true });
      }
    }
  }
}
