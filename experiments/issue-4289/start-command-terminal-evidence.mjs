import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = resolve(process.argv[2], 'src/bin/cli.js');
const { ExecutionStore, ExecutionRecord } = await import(new URL('../lib/execution-store.js', pathToFileURL(cli)));
const { resolveExitReason, resolveMemoryExhaustion } = await import(new URL('../lib/exit-reason.js', pathToFileURL(cli)));
const fatal = 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';
const quoted = `[2026-01-01T00:01:00Z] [STDOUT] ${JSON.stringify({ type: 'item.completed', item: { command: `rg '${fatal}'`, aggregated_output: fatal } })}`;
assert.equal(resolveMemoryExhaustion({ exitCode: 137, logTail: quoted }), null);
assert.match(resolveExitReason({ exitCode: 137, logTail: quoted }), /signal \(SIGKILL/u);
assert.equal(resolveMemoryExhaustion({ exitCode: 134, logTail: `2026-01-01T00:01:00.123Z ${fatal}` }).memoryExhaustedReason, fatal);
const interrupted = { exitCode: 137, logTail: fatal, stopRequestedAt: '2026-01-01T00:00:58Z', finishedAt: '2026-01-01T00:01:00Z' };
assert.equal(resolveMemoryExhaustion(interrupted), null);
assert.equal(resolveExitReason(interrupted), 'stopped by request (SIGKILL)');
const cgroupKill = { ...interrupted, oomKilled: true, exitEvidence: { mainOom: true } };
assert.equal(resolveExitReason(cgroupKill), 'memory-exhaustion (cgroup-oom-killer)');
assert.equal(resolveMemoryExhaustion(cgroupKill).memoryExhaustedReason, 'Docker reported State.OOMKilled=true');

const fixture = await mkdtemp(join(tmpdir(), 'hive-start-evidence-'));
try {
  const docker = join(fixture, 'docker');
  await writeFile(
    docker,
    `#!/bin/sh
for target do :; done
case "$target" in
  running) echo 'running false' ;;
  paused) echo 'paused true' ;;
  exited) echo 'exited false' ;;
  unavailable) echo 'Cannot connect to the Docker daemon' >&2; exit 1 ;;
  *) echo 'Error: No such object' >&2; exit 1 ;;
esac
`,
    { mode: 0o700 }
  );
  const env = { ...process.env, START_APP_FOLDER: fixture, START_DOCKER_BIN: docker };
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  const store = new ExecutionStore({ appFolder: fixture, useLinks: false });
  const options = sessionName => ({ isolated: 'docker', isolationMode: 'detached', sessionName });
  const save = properties => {
    const record = new ExecutionRecord({ startTime: '2026-01-01T00:00:00Z', ...properties });
    store.save(record);
    return record.uuid;
  };
  const live = ['running', 'paused', 'unavailable'].map(session => save({ options: options(session) }));
  live.push(save({ options: { ...options(), containerId: 'running' } }));
  live.push(save({ options: options() }));
  const stale = save({ options: options('exited') });
  const preview = run('--cleanup-dry-run');
  assert.match(preview, /Found 1 stale record/u);
  assert.ok(preview.includes(stale));
  assert.ok(live.every(id => !preview.includes(id)));
  run('--cleanup');
  for (const id of live) assert.equal(store.get(id).status, 'executing');
  assert.equal(store.get(stale).status, 'executed');

  const terminal = { status: 'executed', exitCode: 137, oomKilled: true, endTime: '2026-01-01T00:01:00Z' };
  const memory = { peakBytes: 3136077824, limitBytes: 3135365120, oomEvents: 2, oomKills: 2 };
  const evidence = { mainOom: false, daemonRestart: false };
  const historical = { number: 1, ...terminal, cgroupMemory: memory, exitEvidence: evidence };
  const oom = save({ ...terminal, cgroupMemory: memory, options: { ...options('oom'), exitEvidence: evidence }, attempt: { number: 2 }, attemptHistory: [historical] });
  const stoppedLog = join(fixture, 'stopped.log');
  await writeFile(stoppedLog, `${quoted}\n${fatal}\n`);
  const stopped = save({ ...terminal, cgroupMemory: memory, logPath: stoppedLog, options: { ...options('stopped'), exitEvidence: evidence, stopRequestedAt: '2026-01-01T00:00:58Z' } });
  const noKill = save({ ...terminal, cgroupMemory: { ...memory, oomKills: 0 }, options: { ...options('no-kill'), exitEvidence: evidence } });
  const restarted = save({ ...terminal, cgroupMemory: memory, options: { ...options('restarted'), exitEvidence: { ...evidence, daemonRestart: true } } });
  const { executions } = JSON.parse(run('--list', '--output-format', 'json'));
  const listed = executions.find(record => record.uuid === oom);
  assert.equal(listed.options.exitEvidence.mainOom, true);
  assert.match(listed.exitReason, /cgroup-oom-killer/u);
  assert.equal(listed.attemptHistory[0].exitEvidence.mainOom, true);
  assert.match(listed.attemptHistory[0].exitReason, /cgroup-oom-killer/u);
  const operatorStop = executions.find(record => record.uuid === stopped);
  assert.equal(operatorStop.exitReason, 'stopped by request (SIGKILL)');
  assert.equal(operatorStop.memoryExhausted, undefined);
  for (const id of [stopped, noKill, restarted]) assert.equal(executions.find(record => record.uuid === id).options.exitEvidence.mainOom, false);
  assert.equal(store.get(oom).options.exitEvidence.mainOom, false, 'listing must preserve the stored evidence');

  const recent = save({ status: 'executed', startTime: '2026-01-02T00:00:00Z' });
  const list = fileURLToPath(new URL('../../src/hive-manager/task/list.mjs', import.meta.url));
  await symlink(cli, join(fixture, '$'));
  const managerEnv = { ...env, HIVE_MIND_STATE_DIR: fixture, PATH: `${fixture}:${env.PATH}` };
  for (const format of ['json', 'text', 'links-notation']) {
    const output = execFileSync(process.execPath, [list, '--limit', '1', '--output-format', format], { encoding: 'utf8', env: managerEnv });
    assert.ok(output.includes(recent));
    assert.ok(!output.includes(stale) && !output.includes(oom));
    if (format === 'json') assert.equal(JSON.parse(output).count, 1);
    else assert.match(output, /(?:Count:|count) 1\b/u);
  }
} finally {
  await rm(fixture, { recursive: true, force: true });
}
