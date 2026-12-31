/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { registerWait, checkWait, inspectQuotaWaits, requestQuotaRecheck } from '../src/codex-state/limit-recovery.mjs';
import * as health from '../src/hive-manager/task/health.mjs';

const allowed = { success: true, usage: { allModels: { percentage: 5 } } };
const start = Date.now();
async function pair(t) {
  const directory = await mkdtemp(join(tmpdir(), 'quota-control-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const a = randomUUID(),
    b = randomUUID();
  for (const session of [a, b]) await registerWait(directory, session + '.1', start + 86400000, start);
  return { a, b, directory };
}

test('targeted recheck cannot postpone another worker’s scheduled check', async t => {
  const { a, b, directory } = await pair(t);
  assert.equal(await requestQuotaRecheck(a, directory), true);
  assert.equal(await requestQuotaRecheck(a, directory), false);
  const verify = async () => allowed;
  assert.equal(await checkWait(directory, a + '.1', { verify, now: () => start + 59000 }), 'resume');
  assert.equal(await requestQuotaRecheck(a, directory), false);
  assert.equal(await checkWait(directory, b + '.1', { verify: assert.fail, now: () => start + 59999 }), 'waiting');
  assert.equal(await checkWait(directory, b + '.1', { verify, now: () => start + 60000 }), 'resume');
});

test('a late verifier cannot authorize a resume after its lease expires', async t => {
  const { a, directory } = await pair(t);
  await requestQuotaRecheck(a, directory);
  let time = start;
  assert.equal(
    await checkWait(directory, a + '.1', {
      now: () => time,
      verify: async () => {
        time += 11000;
        return allowed;
      },
    }),
    'waiting'
  );
  assert.equal((await inspectQuotaWaits(directory)).claimed, 0);
  assert.equal(await checkWait(directory, a + '.1', { now: () => time, verify: async () => allowed }), 'resume');
});

test('manager output never forwards arbitrary wait store fields', async t => {
  const { directory } = await pair(t);
  const path = join(directory, 'limit-waiters.json');
  const state = JSON.parse(await readFile(path, 'utf8'));
  state.sample = { verified: false, category: 'privateText', windows: [5, 'privateText'], extra: 'privateText' };
  await writeFile(path, JSON.stringify(state));
  const report = await inspectQuotaWaits(directory);
  assert.doesNotMatch(JSON.stringify(report), /privateText/);
  assert.deepEqual(report.sample, { verified: false, category: 'unknown', windows: [5, null] });
});

test('only a unique live Codex wait can receive a manual recheck', () => {
  const session = randomUUID();
  const row = { id: session, session, execution: randomUUID(), executionStatus: 'executing', tool: 'codex', status: 'running', phase: 'verifying', provider: 'codex', container: 'running' };
  const allowed = rows => health.canRecheckQuota(rows, session, { pending: [session] });
  assert.equal(allowed([row]), true);
  assert.equal(allowed([row, row]), false);
  for (const delta of [{ stale: true }, { stop: true }, { phase: 'executing' }, { tool: 'claude' }, { provider: 'claude' }, { executionStatus: 'executed' }, { exitCode: 0 }, { container: 'paused' }, { status: 'paused' }, { execution: null }]) assert.equal(allowed([{ ...row, ...delta }]), false);
});

test('manager process refuses stale execution evidence and leaves the claim to the worker', { timeout: 15000 }, async t => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { createBotStateStore } = await import('../src/lib/telegram/state/state-store.mjs');
  const { sessionToTask } = await import('../src/lib/telegram/state/instance-state.mjs');
  const { a, b, directory } = await pair(t);
  const at = new Date().toISOString();
  const env = { PATH: directory + ':' + process.env.PATH, HOME: directory, CODEX_AUTH_HOME: directory, START_APP_FOLDER: directory, HIVE_MIND_STATE_DIR: directory, HIVE_MIND_CLINK: 'off' };
  const store = createBotStateStore({ dir: directory, env, log: () => {} });
  const uuid = randomUUID();
  await store.update(state => {
    state.instance = { heartbeatAt: at, heartbeatMs: '60000' };
    state.tasks[a] = sessionToTask(a, { tool: 'codex', isolationBackend: 'docker', command: 'solve', executionUuid: uuid, solveProgress: { event: { phase: 'verifying', provider: 'codex', at } } });
  });
  await writeFile(join(directory, 'docker'), '#!/bin/sh\necho "' + a + ' running"\n', { mode: 0o700 });
  const run = async () => JSON.parse((await promisify(execFile)(process.execPath, ['src/hive-manager/task/health.mjs', '--recheck', a], { env })).stdout);
  const record = delta => writeFile(join(directory, 'executions.lino'), JSON.stringify([{ uuid, status: 'executing', options: { sessionName: a }, ...delta }]));
  await record({ exitCode: 0 });
  await assert.rejects(run, /No confirmed live/);
  await record({ options: { sessionName: b } });
  await assert.rejects(run, /No confirmed live/);
  await record({});
  assert.equal((await run()).requested, true);
  assert.equal((await run()).requested, false);
  const verify = async () => allowed;
  assert.equal(await checkWait(directory, b + '.1', { verify }), 'waiting');
  assert.equal(await checkWait(directory, a + '.1', { verify }), 'resume');
  assert.equal((await inspectQuotaWaits(directory)).claimed, 1);
});
