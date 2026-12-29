import { performance } from 'node:perf_hooks';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { prepareStorageDirectory } from '../../lib/runtime/storage-directory.mjs';
import { auditDatabase } from './integrity.mjs';
import { restoreHistory, databaseName, repairHistory, snapshot } from '../sqlite.mjs';
import { mergeDatabase } from '../merge.mjs';

async function databases(directory) {
  const files = new Set(await fs.readdir(directory));
  for (const file of files) {
    const name = file.replace(/-(?:wal|shm|journal)$/u, '');
    if (name !== file && databaseName.test(name) && !files.has(name)) throw Object.assign(new Error('Orphaned Codex SQLite sidecar for ' + name), { code: 'SQLITE_ORPHANED_SIDECAR' });
  }
  return [...files].filter(name => databaseName.test(name)).sort();
}

async function perform(request) {
  const { operation, sqlite, root, baseline, work, sessionId, verbose, checkOnly } = request;
  const warn = warning => process.send({ warning });
  const options = { warn, verbose, checkOnly };
  if (operation === 'audit') return auditDatabase(request, warn);
  if (operation === 'restore') return restoreHistory(sqlite, request.source, warn);
  if (operation === 'history') return repairHistory(sqlite, options);
  if (operation === 'prepare') {
    await repairHistory(sqlite, options);
    await prepareStorageDirectory(path.dirname(root));
    // Never let two launches reuse the same writable directory.
    await fs.mkdir(root, { mode: 0o700 });
    try {
      await fs.mkdir(work, { mode: 0o700 });
      await fs.mkdir(baseline, { mode: 0o700 });
      for (const name of await databases(sqlite)) {
        const original = path.join(baseline, name);
        await snapshot(path.join(sqlite, name), original);
        await fs.copyFile(original, path.join(work, name), constants.COPYFILE_FICLONE);
        if (options.verbose) warn(`[codex-sqlite] ${sessionId} snapshot ${name} ${(await fs.stat(original)).size} bytes`);
      }
    } catch (error) {
      try {
        await fs.rm(root, { recursive: true, force: true });
      } catch {
        if (error instanceof Error) error.cleanupFailed = true;
      }
      throw error;
    }
  } else if (operation === 'merge') {
    await repairHistory(sqlite, { warn, verbose });
    // Never infer deletions from a missing or damaged file. Retain the fork
    // for recovery instead of replacing good data or losing the evidence.
    await repairHistory(work, { warn, verbose, checkOnly: true });
    const names = await databases(work);
    if ((await databases(baseline)).some(name => !names.includes(name))) throw new Error('Missing Codex SQLite work database. Restore it before merging.');
    const staging = await fs.mkdtemp(path.join(root, 'merge-'));
    try {
      for (const name of names) {
        const started = performance.now();
        const changed = await mergeDatabase({ name, sqlite, work, baseline, staging });
        if (verbose) warn(`[codex-sqlite] ${sessionId} ${changed ? 'merged' : 'unchanged'} ${name} durationMs=${Math.round(performance.now() - started)}`);
      }
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  } else throw new Error('Unknown SQLite operation.');
}

process.once('message', async request => {
  try {
    const result = await perform(request);
    const { maxRSS, userCPUTime, systemCPUTime } = process.resourceUsage();
    process.send({ done: true, result, maxRSS, userCPUTime, systemCPUTime });
  } catch (error) {
    const { message, code, errcode, errno, syscall, cleanupFailed } = error;
    process.send({ failure: { message, code, errcode, errno, syscall, cleanupFailed } });
  } finally {
    process.disconnect();
  }
});
