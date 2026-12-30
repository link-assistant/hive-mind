/** Locate installed commands without executing them or trusting relative PATH. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

export const nativeCommandRevision = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

export async function locateNativeCommand(command, searchPath) {
  if (typeof command !== 'string' || !command || command.includes('\0')) throw new Error('Invalid installed command.');
  const candidates = path.isAbsolute(command)
    ? [command]
    : !command.includes('/')
      ? (searchPath || '')
          .split(path.delimiter)
          .filter(entry => path.isAbsolute(entry))
          .map(entry => path.join(entry, command))
      : [];
  let denied = false;
  for (const candidate of candidates) {
    try {
      await fs.access(candidate, constants.X_OK);
      // X_OK on a directory grants traversal, not execution as a program.
      if (!(await fs.stat(candidate)).isFile()) {
        denied = true;
        continue;
      }
    } catch (error) {
      if (error.code === 'EACCES') denied = true;
      if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) continue;
      throw error;
    }
    // Retain the selected bin link so activation can check its identity again.
    return path.join(await fs.realpath(path.dirname(candidate)), path.basename(candidate));
  }
  if (denied) throw Object.assign(new Error('Installed command is not executable.'), { code: 'EACCES' });
  throw new Error('Installed command is unavailable.');
}

// Prompt guidance is optional. A fulfilled command-stream result alone never
// established that the executable was on the task's PATH.
export async function checkAgentCommanderGuidance({ argv, log }, searchPath = process.env.PATH) {
  if (!argv.promptSubagentsViaAgentCommander) return;
  try {
    await locateNativeCommand('start-agent', searchPath);
    argv.agentCommanderInstalled = true;
  } catch (error) {
    argv.agentCommanderInstalled = false;
    const reason = error?.code === 'EACCES' ? 'not executable' : 'unavailable';
    await log(`⚠️ agent-commander is ${reason}. Skipping prompt guidance. Check PATH and the @link-assistant/agent-commander installation.`);
  }
}
