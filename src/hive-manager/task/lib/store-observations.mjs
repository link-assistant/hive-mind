// Installed next to start-command's execution-store. The atomic .lino file
// is authoritative. Never wait for clink while holding executions.lock.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

function debug(message) {
  if (process.env.START_DEBUG === '1') console.error('[DEBUG] ' + message);
}

export function mirrorRecords(store, ids, LockManager) {
  if (!store.useLinks || !ids.length) return;
  try {
    const lock = new LockManager(store.linksDbPath + '.lock');
    if (!lock.acquire()) throw new Error('Links mirror busy');
    try {
      // A faster save or resume may already have superseded the caller.
      const wanted = new Set(ids);
      for (const record of store.readLinoRecords()) {
        if (wanted.has(record.uuid) && !store.writeLinksRecord(record)) debug('Links mirror write failed for ' + record.uuid);
      }
    } finally {
      lock.release();
    }
  } catch {
    debug('Could not refresh the Links mirror. Run syncToLinks to repair it.');
  }
}

export function deferMirror(store, ids) {
  if (!store.useLinks || !ids.length) return;
  // A single short-lived worker per changed batch. Only execution IDs
  // cross the process boundary, never command lines or credentials.
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), store.appFolder, ...ids], { detached: true, stdio: process.env.START_DEBUG === '1' ? ['ignore', 'ignore', 'inherit'] : 'ignore' });
    child.on('error', () => debug('Could not start the Links mirror worker'));
    child.on('exit', code => {
      if (code !== 0) debug('Links mirror worker failed. Run syncToLinks to repair it.');
    });
    child.unref();
  } catch {
    debug('Could not schedule the Links mirror worker');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  import('./execution-store.js')
    .then(({ ExecutionStore, LockManager }) => mirrorRecords(new ExecutionStore({ appFolder: process.argv[2] }), process.argv.slice(3), LockManager))
    .catch(() => {
      debug('Could not initialize the Links mirror worker');
      process.exitCode = 1;
    });
}

// A Docker observation is safe to apply only to a uniquely identified row.
function indexUnique(rows) {
  const index = new Map();
  for (const row of rows) {
    if (!row.uuid || index.has(row.uuid)) throw new Error('Ambiguous execution identity');
    index.set(row.uuid, row);
  }
  return index;
}

// Collect removals and reconciled pauses from a single Docker probe. Take
// one best-effort lock, skip changed attempts and write the store once.
export function persistObservations(store, originals, results, LockManager, pause) {
  const changed = [];
  try {
    const previous = indexUnique(originals);
    indexUnique(results);
    const observations = results.filter(result => result.pauseReconciled || (result.containerState === 'removed' && previous.get(result.uuid)?.containerState !== 'removed'));
    if (!observations.length || existsSync(store.lockFilePath)) return;
    const lock = new LockManager(store.lockFilePath);
    if (!lock.tryAcquire()) {
      debug('Execution store became busy before observation persistence');
      return;
    }
    try {
      const records = store.readLinoRecords();
      const indexed = indexUnique(records);
      for (const result of observations) {
        const record = indexed.get(result.uuid);
        if (!record || !isDeepStrictEqual(record, previous.get(result.uuid))) continue;
        if (result.containerState === 'removed' && ['executed', 'timed_out'].includes(record.status)) {
          record.containerState = 'removed';
          record.containerRemovedObservedAt ||= result.containerRemovedObservedAt;
        }
        // Reuse start-command's pause field selection without a nested save.
        pause.persistPauseReconciliation({ get: () => record, save: () => {} }, result);
        if (!isDeepStrictEqual(record, previous.get(result.uuid))) changed.push(record.uuid);
      }
      if (changed.length) store.writeLinoRecords(records);
    } finally {
      lock.release();
    }
    deferMirror(store, changed);
  } catch {
    debug('Skipping execution observations until the next status query');
  }
}
