import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { codexStatePaths } from '../shared.mjs';
import { withCodexStorage, databaseName } from '../storage-lock.mjs';
import { runMaintenance } from './run.mjs';

async function entries(directory) {
  try {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || (await fs.realpath(directory)) !== directory) throw new Error('Unsafe Codex storage directory');
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}
async function* stores(sqlite) {
  yield { directory: sqlite, copy: 'host' };
  for (const entry of await entries(sqlite + '-forks')) {
    if (!entry.isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(entry.name)) continue;
    for (const kind of ['base', 'work']) yield { directory: path.join(sqlite + '-forks', entry.name, kind), copy: entry.name + '/' + kind };
  }
}

export async function auditStores({ sqlite, signal, warn = console.warn, checkOnly = false, pause = 0 }) {
  const results = [];
  for await (const { directory, copy } of stores(sqlite)) {
    for (const { name } of await entries(directory)) {
      if (!databaseName.test(name)) continue;
      signal?.throwIfAborted();
      const report = line => warn('[codex-sqlite] ' + copy + ' ' + line);
      try {
        const result = await withCodexStorage(sqlite, ({ lockFd }) => runMaintenance({ operation: 'audit', sqlite, directory, name, checkOnly }, lockFd, report, { signal }), { waitMs: 1000, signal });
        results.push({ copy, name, ...result });
      } catch (error) {
        signal?.throwIfAborted();
        report(name + ' validation deferred: ' + (error.code || error.message));
        results.push({ copy, name, error: error.code || error.message });
      }
      // Yield history.lock between files, including between retained copies.
      if (pause) await delay(pause, undefined, { signal, ref: false });
    }
  }
  return results;
}
export async function scheduleAudits(signal) {
  const { sqlite } = codexStatePaths(os.homedir());
  try {
    await delay(60000, undefined, { signal, ref: false });
    while (!signal.aborted) {
      let retry = true;
      try {
        const results = await auditStores({ sqlite, signal, pause: 1000 });
        retry = results.some(entry => entry.error);
      } catch (error) {
        if (!signal.aborted) console.warn('[codex-sqlite] Audit unavailable', error.code || error.name);
      }
      await delay(retry ? 3600000 : 86400000, undefined, { signal, ref: false });
    }
  } catch (error) {
    if (!signal.aborted) console.warn('[codex-sqlite] Audit interrupted', error.code || error.name);
  }
}
