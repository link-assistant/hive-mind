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

// A failed validation cannot be retried in the same staging directory.
// Reopen all inputs after repair and allow at most one repair per copy.
async function settle(request, name, warn) {
  const { sqlite, root, baseline, work } = request;
  // Bound diagnostics even when upstream adds many tables.
  let count = 0;
  const trace = request.verbose
    ? (kind, ms) => {
        if (++count <= 64) warn(`[codex-sqlite] ${name} query=${kind} durationMs=${ms.toFixed(2)}`);
        else if (count === 65) warn(`[codex-sqlite] ${name} query sample limit reached`);
      }
    : undefined;
  const copies = new Map(Object.entries({ sqlite, baseline, work }));
  for (;;) {
    const staging = await fs.mkdtemp(path.join(root, 'merge-'));
    let directory;
    try {
      return await mergeDatabase({ name, sqlite, work, baseline, staging, trace });
    } catch (error) {
      if (error.code !== 'SQLITE_INVALID_INPUT' || !copies.has(error.copy)) throw error;
      directory = copies.get(error.copy);
      copies.delete(error.copy);
      warn('[codex-sqlite] ' + error.message);
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
    await auditDatabase({ sqlite, directory, name, checkOnly: false }, warn);
  }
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
    const differences = [];
    const databasesMerged = [];
    for (const name of names) {
      const started = performance.now();
      try {
        const changed = await settle(request, name, warn);
        if (/^(state|thread_history|turn_metadata)_\d{1,5}\.sqlite$/.test(name)) databasesMerged.push({ name, changed: Boolean(changed), durationMs: Math.round(performance.now() - started), finishedAt: new Date().toISOString() });
        if (verbose) warn(`[codex-sqlite] ${sessionId} ${changed ? 'merged' : 'unchanged'} ${name} durationMs=${Math.round(performance.now() - started)}`);
      } catch (error) {
        if (error.code !== 'SCHEMA_MISMATCH') throw error;
        differences.push(error.message);
      }
    }
    if (differences.length) throw Object.assign(new Error(differences.join(' ')), { code: 'SCHEMA_MISMATCH' });
    return databasesMerged;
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
