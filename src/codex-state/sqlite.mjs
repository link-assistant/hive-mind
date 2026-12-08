import fs from 'node:fs/promises';
import path from 'node:path';

const missing = error => {
  if (error.code === 'ENOENT') return null;
  throw error;
};

/** Snapshot existing operator databases without copying a live SQLite WAL. */
export async function importCodexSqliteState(codexHome, sqliteHome, { io = fs } = {}) {
  if (codexHome === sqliteHome) return;
  const directory = await io.lstat(codexHome).catch(missing);
  if (!directory) return;
  if (!directory.isDirectory()) throw new Error('Codex SQLite import requires a physical Codex home directory.');
  const entries = await io.readdir(codexHome, { withFileTypes: true });
  for (const entry of entries) {
    // Agent memory stays private and disabled in shared task homes.
    if (!entry.isFile() || !/^(?:state|thread_history|logs|goals|queue)_\d+\.sqlite$/u.test(entry.name)) continue;
    const target = path.join(sqliteHome, entry.name);
    if (await io.lstat(target).catch(missing)) continue;
    const { DatabaseSync, backup } = await import('node:sqlite');
    const staging = await io.mkdtemp(path.join(sqliteHome, '.import-'));
    try {
      const source = new DatabaseSync(path.join(codexHome, entry.name), { readOnly: true });
      const snapshot = path.join(staging, entry.name);
      try {
        await backup(source, snapshot);
      } finally {
        source.close();
      }
      await io.chmod(snapshot, 0o600);
      // Another launcher can publish first. Preserve whichever database is
      // already at the shared path, including any writes made since import.
      await io.link(snapshot, target).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
    } finally {
      await io.rm(staging, { recursive: true, force: true });
    }
  }
}
