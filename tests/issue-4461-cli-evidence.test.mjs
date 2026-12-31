/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { detectCITools, generateCICheckReport, runLocalCIChecks } from '../src/lib/ci/local-ci-checks.mjs';
import { runCommand, runStrict } from '../src/lib/ci/run-command.mjs';
import { runHiveScreens } from '../src/lib/cli/hive/screens.mjs';
import { runStartupChecks } from '../src/lib/cli/hive/startup-checks.mjs';

test('missing checks and broken discovery cannot certify local CI', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'ci space '));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  assert.equal((await runLocalCIChecks(cwd, await detectCITools(cwd))).success, false);
  await writeFile(join(cwd, 'package.json'), '{');
  await writeFile(join(cwd, 'ruff.toml'), '');
  const calls = [];
  const runner = async (cmd, args, options) => {
    calls.push([cmd, args, options.cwd]);
    return { code: 0 };
  };
  const result = await runLocalCIChecks(cwd, await detectCITools(cwd), { runner });
  assert.deepEqual(calls, [['ruff', ['check', '.'], cwd]]);
  assert.equal(result.success, false);
  assert.match(generateCICheckReport(result), /package.json/);
  await writeFile(join(cwd, 'package.json'), '{"devDependencies":{"vitest":"1"}}');
  const tools = await detectCITools(cwd);
  assert.equal((await runLocalCIChecks(cwd, tools, { runner, runTests: true })).success, true);
  assert.deepEqual(calls.at(-1), ['npm', ['test'], cwd]);
  assert.equal((await runLocalCIChecks(cwd, tools, { runner: async () => ({ code: 0, signal: 'SIGTERM' }) })).success, false);
});

test('CI spawn errors settle once, signals and contradictory receipts fail strict mode', async () => {
  const refused = await runCommand('test', [], {
    spawner: () => {
      throw new Error('denied');
    },
  });
  assert.equal(refused.code, 1);
  assert.match(refused.message, /denied/);
  const spawner = () => {
    const child = new EventEmitter();
    globalThis.queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
    return child;
  };
  assert.equal((await runCommand('test', [], { spawner })).signal, 'SIGTERM');
  for (const result of [{ code: 0, signal: 'SIGTERM' }, { code: 0, killed: true }, { code: 0, exitCode: 1 }, null]) await assert.rejects(runStrict('test', [], { runner: async () => result }), { name: 'CommandFailedError' });
});

test('screen listing, capture, cleanup and action failures are not empty results or success', async () => {
  const errors = [];
  const fail = async () => {
    throw new Error('denied');
  };
  const deps = { log: () => {}, error: msg => errors.push(msg), exec: async () => ({ stdout: '123.test (Detached)\n' }), fsModule: { readFile: async () => 'Process completed PR merged!', unlink: async () => {} }, captureOptions: { settleMs: 0 } };
  for (const override of [{ exec: fail }, { exec: cmd => (cmd === 'screen -ls' ? deps.exec() : fail()) }, { fsModule: { ...deps.fsModule, readFile: fail } }, { fsModule: { ...deps.fsModule, unlink: fail } }, { closeScreen: fail }, { spawnScreen: fail }]) {
    assert.equal(await runHiveScreens([override.spawnScreen ? '--enter' : '--close'], { ...deps, closeScreen: assert.fail, ...override }), 1);
    assert.match(errors.pop(), /denied/);
  }
});

test('failed hive preflight remains terminal if safeExit returns', async () => {
  const deps = { argv: {}, log: () => {}, safeExit: () => {}, ensureDiskSpaceForWorker: async () => ({ ok: true }), checkSystem: async () => ({ success: false }), validateToolConnection: assert.fail };
  assert.equal((await runStartupChecks(deps)).stopped, 'system_check_failed');
  assert.equal((await runStartupChecks({ ...deps, checkSystem: async () => ({ success: true }), validateToolConnection: async () => false })).stopped, 'connection_failed');
});
