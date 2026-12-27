import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { dockerCodexExecutionHome, prepareCodexRolloutAliases } from '../lib/agents/codex/task-scope.mjs';
import { codexStatePaths } from './shared.mjs';

/** Rebase stock Codex's thread index while all writers are stopped. */
export async function migrateLegacyCodexRolloutPaths(home = os.homedir()) {
  const { sqlite } = codexStatePaths(home);
  const file = path.join(sqlite, 'state_5.sqlite');
  const info = await fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return 0;
  if (!info.isFile() || info.nlink !== 1 || (await fs.realpath(sqlite)) !== sqlite) throw new Error('Expected the Codex database inside the persisted .codex directory.');

  await prepareCodexRolloutAliases(home, path.join(home, '.codex'));
  const legacyHome = path.join(home, '.hive-mind', 'codex-execution');
  const executionHome = dockerCodexExecutionHome(home);
  const db = new DatabaseSync(file);
  try {
    const update = db.prepare(`
      UPDATE threads
      SET rollout_path = :current || substr(rollout_path, length(:previous) + 1)
      WHERE substr(rollout_path, 1, length(:previous)) = :previous
    `);
    db.exec('BEGIN IMMEDIATE');
    let updated = 0;
    for (const directory of ['sessions', 'archived_sessions']) {
      updated += update.run({
        previous: path.join(legacyHome, directory) + path.sep,
        current: path.join(executionHome, directory) + path.sep,
      }).changes;
    }
    db.exec('COMMIT');
    return updated;
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const updated = await migrateLegacyCodexRolloutPaths();
  console.log(`Updated ${updated} legacy Codex rollout paths.`);
}
