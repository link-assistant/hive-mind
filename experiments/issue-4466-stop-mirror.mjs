// node experiments/issue-4466-stop-mirror.mjs path/to/node_modules/start-command
// Temporary synthetic records only. The runner never connects to Docker.
import process from 'node:process';
import console from 'node:console';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';

const root = resolve(process.argv[2]);
const load = file => import(pathToFileURL(join(root, 'src/lib', file + '.js')));
const { ExecutionStore, ExecutionRecord } = await load('execution-store');
const { controlExecution, ControlAction } = await load('execution-control');
for (const mode of ['disabled', 'installed', 'delayed']) {
  const appFolder = mkdtempSync(join(tmpdir(), 'stop-test-'));
  try {
    const store = new ExecutionStore({ appFolder, useLinks: mode === 'installed' });
    if (mode === 'installed' && !store.useLinks) continue;
    const record = new ExecutionRecord({ command: 'true', options: { isolated: 'docker', sessionName: 'fixture', isolationMode: 'detached' } });
    store.save(record);
    const calls = [];
    const original = store.execClink.bind(store);
    if (mode === 'delayed') store.useLinks = true;
    store.execClink = (...args) => {
      const start = performance.now();
      if (mode === 'delayed') spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},250)'], { stdio: 'ignore' });
      const result = mode === 'delayed' ? { success: false, output: 'simulated delay' } : original(...args);
      calls.push([Math.round(start - t0), Math.round(performance.now() - start), result.success]);
      return result;
    };
    const t0 = performance.now();
    let first;
    controlExecution(store, record.uuid, ControlAction.STOP, (command, args) => {
      if (first === undefined) {
        assert.equal(command, 'docker');
        assert.equal(args[0], 'stop');
        first = Math.round(performance.now() - t0);
        console.log(JSON.stringify({ mode, preDispatchClink: calls, dispatchMs: first }));
      }
      return { success: true, stdout: '' };
    });
    assert.ok(first !== undefined);
    if (mode === 'delayed') assert.ok(first >= 500);
  } finally {
    rmSync(appFolder, { recursive: true, force: true });
  }
}
