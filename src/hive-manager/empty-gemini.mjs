import { lstat, link, unlink, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';

export async function emptyGemini(args, home = homedir()) {
  const [action, kind, receipt, ...extra] = args;
  if (!['inspect', 'save', 'restore'].includes(action) || !['config', 'antigravity-cli'].includes(kind) || extra.length || (action === 'restore' ? !/^[0-9a-f-]{36}$/.test(receipt) : receipt !== undefined)) throw new Error('Use audit-config empty-gemini inspect|save|restore config|antigravity-cli [BACKUP_UUID]');
  const target = resolve(home, '.gemini', kind, 'mcp_config.json');
  const backups = resolve(home, '.hive-mind', 'empty-gemini');
  const id = receipt || randomUUID();
  const backup = join(backups, kind + '-' + id);
  const source = action === 'restore' ? backup : target;
  const destination = action === 'restore' ? target : backup;
  const inspect = async path => {
    if ((await realpath(dirname(path))) !== dirname(path)) throw new Error('Linked parent');
    const parent = await lstat(dirname(path));
    const file = await lstat(path);
    if (parent.uid !== process.getuid() || parent.mode & 0o022 || file.uid !== parent.uid || !file.isFile() || file.nlink !== 1 || file.size !== 0) throw new Error('Require an owned empty regular file with one link and a private writable parent');
    return file;
  };
  try {
    const original = await inspect(source);
    if (action === 'inspect') return { target, empty: true };
    if (action === 'save') await prepareStorageDirectory(backups);
    if ((await realpath(dirname(destination))) !== dirname(destination)) throw new Error('Linked destination');
    const parent = await lstat(dirname(destination));
    if (parent.uid !== process.getuid() || parent.mode & 0o022) throw new Error('Unsafe destination');
    // link(2) cannot overwrite an existing backup or new configuration.
    // A crash with two links leaves the global audit closed for inspection.
    await link(source, destination);
    for (const path of [source, destination]) {
      const current = await lstat(path);
      if (current.ino !== original.ino || current.dev !== original.dev || current.size !== 0 || current.nlink !== 2) throw new Error('File changed during recovery. Preserve both entries');
    }
    await unlink(source);
    await inspect(destination);
    return { target, action, backup: id, next: 'Run hive-manager audit-config before starting the bot.' };
  } catch (error) {
    throw new Error(action + ' ' + target + ' failed (' + (error.code || error.message) + ')', { cause: error });
  }
}
