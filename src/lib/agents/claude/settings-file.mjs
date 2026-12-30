import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { readRegularFileText, MAX_PROJECTED_BYTES } from '../../config/regular-file.mjs';
import { parseConfigContent } from '../../config/json-config.mjs';

export function parseClaudeSettings(text) {
  if (text === null) return null;
  if (!text.trim()) throw new Error('Empty Claude settings. Restore valid JSON before retrying.');
  const settings = parseConfigContent(text, { allowComments: false });
  for (const name of ['env', 'attribution', 'permissions', 'mcpServers']) {
    const field = settings[name];
    if (field !== undefined && (!field || typeof field !== 'object' || Array.isArray(field))) throw new Error('Invalid Claude settings. Expected an object in ' + name);
  }
  if (settings.disallowedTools !== undefined && (!Array.isArray(settings.disallowedTools) || settings.disallowedTools.some(tool => typeof tool !== 'string'))) throw new Error('Invalid Claude disallowedTools list');
  return settings;
}

// Serialize the two Hive merges across processes. Never evict a lock by age.
// Recheck for edits by nonparticipating writers before publishing the file.
export async function updateClaudeSettings(file, merge) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + '.hive-lock';
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (attempt === 40) throw new Error('Claude settings are busy. Check the .hive-lock directory and its owner before retrying.', { cause: error });
      await wait(25);
    }
  }
  const owner = await fs.lstat(lock);
  const checkLock = async () => {
    const current = await fs.lstat(lock);
    if (!owner.isDirectory() || !current.isDirectory() || owner.ino !== current.ino || owner.dev !== current.dev) throw new Error('Claude settings lock ownership changed. Check the active writer.');
  };
  const stage = path.join(lock, 'staged');
  try {
    const before = await readRegularFileText(file);
    const settings = parseClaudeSettings(before) ?? {};
    const result = merge(settings);
    if (!result.changed) return result;
    const data = JSON.stringify(settings, null, 2);
    if (Buffer.byteLength(data) > MAX_PROJECTED_BYTES) throw new Error('Updated Claude settings exceed 1 MiB.');
    await checkLock();
    await fs.writeFile(stage, data, { mode: 0o600, flag: 'wx', flush: true });
    if ((await readRegularFileText(file)) !== before) throw new Error('Claude settings changed during the update. Retry after other writers finish.');
    await checkLock();
    if (before === null) {
      await fs.link(stage, file);
    } else {
      await fs.rename(stage, file);
    }
    if ((await readRegularFileText(file)) !== data) throw new Error('Claude settings update could not be verified. Inspect before retrying.');
    return result;
  } finally {
    await checkLock();
    await fs.rm(stage, { force: true });
    await fs.rmdir(lock);
  }
}
