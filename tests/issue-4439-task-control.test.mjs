/** @hive-mind-test-suite default */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyTaskFailure } from '../src/lib/cli/tasks/failure-signature.mjs';
import { createSessionStore } from '../src/lib/sessions/store.mjs';
import { createIsolationAwareQueueCallback } from '../src/lib/telegram/isolation.mjs';

const repo = 'https://github.com/owner/project';
const id = n => '44390000-0000-4000-8000-00000000000' + n;
test('live and failed stop intent do not classify a task as operator-stopped', () => {
  const task = { status: 'executing', stopRequestedByUser: true, options: { stopRequestedAt: 'old' }, exitCode: 137 };
  assert.equal(classifyTaskFailure(task), undefined);
  task.status = 'failed';
  assert.notEqual(classifyTaskFailure(task), 'operator-stop');
  task.stopDeliveredAt = new Date().toISOString();
  assert.equal(classifyTaskFailure(task), 'operator-stop');
  task.exitEvidence = { mainOom: true };
  assert.equal(classifyTaskFailure(task), 'cgroup-oom');
});

test('manager status, stop and report find all matching URLs and pending launches', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'task-control-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, HIVE_MIND_STATE_DIR: dir, PATH: dir + ':' + process.env.PATH };
  const executions = ['/issues/7', '/pull/8'].map((suffix, i) => ({ uuid: id(i), status: 'executing', command: 'solve ' + repo + suffix, startTime: '2026-01-01T00:00:00Z', stopRequestedByUser: true }));
  await writeFile(
    join(dir, '$'),
    `#!/bin/sh
case "$1" in
--list) echo '${JSON.stringify({ executions })}' ;;
--status) printf '{"uuid":"%s","status":"executing"}' "$2" ;;
--stop) echo "$*" >> "${dir}/calls"
printf 'executionControl\\n  action stop\\n  identifier %s\\n  uuid %s\\n  status signal-sent\\n' "$2" "$2" ;;
*) exit 42;;
esac\n`,
    { mode: 0o700 }
  );
  const store = createSessionStore({ dir });
  await store.persist(id(1), { sessionId: id(1), executionUuid: id(1), url: repo + '/pull/8', resolvedIssueUrl: repo + '/issues/9', isolationBackend: 'docker', startTime: new Date() }, { confirm: true });
  await store.persist(id(2), { sessionId: id(2), launchPending: true, url: repo, isolationBackend: 'docker', startTime: new Date() }, { confirm: true });
  const run = async (...args) => JSON.parse((await promisify(execFile)('bash', ['src/hive-manager/cli.sh', 'tasks', ...args, '--output-format', 'json'], { env })).stdout);
  for (const action of ['status', 'stop']) {
    assert.deepEqual(
      (await run(action, repo + '/issues/7')).map(record => record.uuid),
      [id(0)]
    );
    assert.deepEqual(
      (await run(action, repo + '/pull/8')).map(record => record.uuid),
      [id(1)]
    );
    if (action === 'stop') {
      await assert.rejects(run(action, repo + '/issues/9'), /No matching live/);
    } else {
      assert.deepEqual(
        (await run(action, repo + '/issues/9')).map(record => record.uuid),
        [id(1)]
      );
    }
    const records = await run(action, repo);
    assert.deepEqual(
      records.map(record => record.uuid),
      [id(0), id(1), id(2)]
    );
    assert.equal(records[2].launchPending, true);
  }
  assert.equal((await run('status', id(2))).stopPending, true);
  assert.match(await readFile(join(dir, 'calls'), 'utf8'), /--stop-timeout 3/);
  await run('stop', id(0), '--stop-timeout', '60');
  await run('stop', id(0), '--force');
  const calls = (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n');
  assert.deepEqual(calls.slice(-2), [`--stop ${id(0)} --stop-timeout 60`, `--stop ${id(0)} --stop-timeout 0`]);
  const task = await run('report', '--collect', id(0));
  assert.equal(task.status, 'executing');
  assert.notEqual(task.evidence.signature, 'operator-stop');
  assert.equal((await run('report', '--collect', repo + '/pull/8'))[0].id, id(1));
  assert.ok(Date.parse((await run('report', '--window', id(0))).finishedAt));
});

test('queued fix and task retain their binary and publish launch before dispatch', async () => {
  for (const command of ['fix', 'task']) {
    const calls = [];
    const runner = {
      generateSessionId: () => id(0),
      executeWithIsolation: async binary => {
        calls.push(binary);
        return { success: true, executionUuid: id(1) };
      },
    };
    const execute = createIsolationAwareQueueCallback(
      'docker',
      runner,
      (_, info) => calls.push(info.launchPending || info.executionUuid),
      null,
      false,
      null,
      () => {}
    );
    await execute({ command, url: repo, args: [repo] });
    assert.deepEqual(calls, [true, command, id(1)]);
  }
});

test('one-at-a-time Codex admission holds both repository commands behind live work', async () => {
  const { SolveQueue } = await import('../src/lib/telegram/solve/queue.mjs');
  const queue = new SolveQueue({ autoStart: false });
  queue.checkSystemResources = async () => ({ ok: true });
  queue.checkApiLimits = async active => ({ ok: !active, reasons: ['busy'] });
  let active = 1;
  queue.getExternalProcessingSnapshot = async () => ({ total: active, byTool: { codex: active } });
  for (const command of ['fix', 'task']) queue.enqueue({ command, tool: 'codex', url: repo + command, args: [repo] });
  assert.deepEqual(await queue.findStartableItems(), []);
  active = 0;
  assert.equal((await queue.findStartableItems())[0].item.command, 'fix');
  assert.deepEqual(
    queue.getToolQueue('codex').map(task => task.command),
    ['fix', 'task']
  );
  queue.stop();
});

test('TERM cancels a closed Docker gate before handoff', { timeout: 5000 }, async t => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { buildDockerStartGatedCommand } = await import('../src/lib/docker/isolation/index.mjs');
  const child = spawn('sh', ['-c', buildDockerStartGatedCommand('exit 42', id(3), { failClosed: true })]);
  t.after(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  await new Promise(resolve => setTimeout(resolve, 150));
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [143, null]);
});

test('shutdown cancels concurrent retry and polling delays without starting another attempt', { timeout: 2000 }, async () => {
  const { interruptibleDelay, markShutdownInProgress, resetShutdownStateForTests } = await import('../src/lib/runtime/interruptible-sleep.mjs');
  const listeners = process.listenerCount('SIGTERM');
  try {
    const waits = Array.from({ length: 20 }, () => assert.rejects(interruptibleDelay(60000), { name: 'AbortError' }));
    markShutdownInProgress('SIGTERM');
    await Promise.all(waits);
    await assert.rejects(interruptibleDelay(60000), { name: 'AbortError' });
    assert.equal(process.listenerCount('SIGTERM'), listeners);
  } finally {
    resetShutdownStateForTests();
  }
});

test('the fast monitor delivers a manager stop at registration and detects exit without the slow monitor', async t => {
  const { createStopWatch } = await import('../src/lib/sessions/monitor/stop-watch.mjs');
  const { requestLaunchStop, pendingLaunchStop } = await import('../src/lib/sessions/stop-request.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'task-control-'));
  const previous = process.env.HIVE_MIND_STATE_DIR;
  process.env.HIVE_MIND_STATE_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.HIVE_MIND_STATE_DIR;
    else process.env.HIVE_MIND_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const task = { isolationBackend: 'docker', launchPending: true, sessionId: id(0) };
  const calls = [];
  let live = [];
  const runner = { listRunningDockerNames: async () => live, querySessionStatus: async () => ({ uuid: id(1) }) };
  const controller = new AbortController();
  const watch = createStopWatch({
    sessions: new Map([[id(0), task]]),
    getRunner: async () => runner,
    busy: new Set(),
    signal: controller.signal,
    stop: async (name, options) => {
      calls.push([name, task.executionUuid, options.timeoutSeconds]);
      return { success: true };
    },
    check: async name => calls.push(name),
    onError: assert.fail,
  });
  await requestLaunchStop(id(0), false, 2);
  await watch();
  assert.deepEqual(calls, []);
  live = [id(0)];
  await watch();
  assert.equal(await pendingLaunchStop(id(0)), null);
  task.launchPending = false;
  await watch();
  live = [];
  await watch();
  controller.abort();
  await watch();
  assert.deepEqual(calls, [[id(0), id(1), 2], id(0)]);
});

test('Codex evidence counts actual turns and command runs and attributes a Docker stop', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'task-evidence-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ...process.env, HIVE_MIND_STATE_DIR: cwd, PATH: cwd + ':' + process.env.PATH };
  const taskId = id(7);
  const command = 'private task command';
  const runItem = (type, id, command) => ({ type: `item.${type}`, item: { id, type: 'command_execution', command } });
  const events = [
    { type: 'turn.completed' }, // The bounded log can start after turn.started.
    { type: 'turn.started' },
    runItem('started', 'item_1', command),
    runItem('completed', 'item_1', command),
    runItem('started', 'item_2', 'rg no rollout found for thread id'),
    runItem('completed', 'item_2', 'rg no rollout found for thread id'),
    { type: 'turn.completed' },
    { type: 'thread.started' },
    { type: 'turn.started' },
    runItem('started', 'item_1', command),
    { type: 'turn.failed' },
  ];
  const log = events.map(event => `2026-12-13T17:00:00.123456789Z [2026-12-13T17:00:00.123Z] [STDOUT] ${JSON.stringify(event)}`);
  log.push('[2026-12-13T17:00:00.123Z] [STDERR] {"type":"turn.completed"}', '{"type":', '{"type":"item.completed","item":{"type":"mcp_tool_call","result":{"type":"turn.completed"}}}');
  log.push('[2026-12-13T17:00:00.123Z] [INFO] ⚠️  Session interrupted (SIGTERM)');
  const logPath = join(cwd, 'codex.log');
  await writeFile(logPath, `${log.join('\n')}\n`);
  const task = { uuid: taskId, status: 'executed', exitCode: 137, memoryExhausted: true, endTime: '2026-12-13T17:01:00Z', logPath, options: { isolated: 'docker', stopRequestedAt: '2026-12-13T17:00:00Z' } };
  await writeFile(
    join(cwd, '$'),
    `#!/bin/sh
echo '${JSON.stringify({ executions: [task] })}'
`,
    { mode: 0o700 }
  );
  const report = mode => promisify(execFile)('bash', ['src/hive-manager/cli.sh', 'tasks', 'report', mode, taskId], { env });
  const collection = await report('--collect');
  const { evidence } = JSON.parse(collection.stdout);
  assert.equal(evidence.turns, 3);
  assert.deepEqual(evidence.repeatedCommands, [2]);
  assert.equal(evidence.signature, 'operator-stop');
  assert.doesNotMatch(collection.stdout, /private task command/);
  await assert.rejects(report('--incident'), /Operator stop .*not a publishable crash/);
});

test('a second force stop survives acknowledgement of a slower graceful stop', async t => {
  const { createStopWatch } = await import('../src/lib/sessions/monitor/stop-watch.mjs');
  const { requestLaunchStop, pendingLaunchStop } = await import('../src/lib/sessions/stop-request.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'stop-overlap-'));
  const previous = process.env.HIVE_MIND_STATE_DIR;
  process.env.HIVE_MIND_STATE_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.HIVE_MIND_STATE_DIR;
    else process.env.HIVE_MIND_STATE_DIR = previous;
    await rm(dir, { force: true, recursive: true });
  });
  const calls = [];
  const options = {
    sessions: new Map([[id(0), { isolationBackend: 'docker', sessionId: id(0), executionUuid: id(1) }]]),
    busy: new Set(),
    getRunner: async () => ({ listRunningDockerNames: async () => [id(0)] }),
    stop: async (name, intent) => {
      calls.push(intent.force);
      if (!intent.force) await requestLaunchStop(name, true, 0);
      return { success: true };
    },
    check: assert.fail,
    onError: assert.fail,
  };
  await requestLaunchStop(id(0), false, 3);
  await createStopWatch(options)();
  assert.equal((await pendingLaunchStop(id(0)))?.force, true);
  await createStopWatch(options)();
  assert.deepEqual(calls, [false, true]);
  assert.equal(await pendingLaunchStop(id(0)), null);
  options.sessions.get(id(0)).stopResumeCount = 1;
  const identity = { executionUuid: id(1), container: id(0) };
  await requestLaunchStop(id(0), true, 0, { ...identity, resumeCount: 0 });
  await createStopWatch(options)();
  assert.equal(await pendingLaunchStop(id(0)), null);
  assert.deepEqual(calls, [false, true]);
  await requestLaunchStop(id(0), true, 0, { ...identity, resumeCount: 1 });
  await createStopWatch(options)();
  assert.deepEqual(calls, [false, true, true]);
  // Old files are still accepted, but malformed values cannot request a kill.
  const path = join(dir, 'stop-' + id(0) + '.json');
  await writeFile(path, JSON.stringify({ force: false, timeoutSeconds: 2 }));
  assert.equal((await pendingLaunchStop(id(0))).timeoutSeconds, 2);
  await writeFile(path, JSON.stringify({ force: 'false' }));
  await assert.rejects(pendingLaunchStop(id(0)), /Invalid stop request/);
});

test('task controls refuse ambiguous inventories before sending any stop', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'control-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, HIVE_MIND_STATE_DIR: dir, PATH: dir + ':' + process.env.PATH };
  await writeFile(
    join(dir, '$'),
    `#!/bin/sh
case "$1" in
--list) cat "$HIVE_MIND_STATE_DIR/list" ;;
--stop) echo "$2" >> "$HIVE_MIND_STATE_DIR/calls" ;;
*) exit 42 ;;
esac`,
    { mode: 0o700 }
  );
  const task = { uuid: id(0), status: 'executing', alias: 'reused' };
  for (const [list, target, snapshot] of [
    [{ executions: [task, { ...task, uuid: id(1) }] }, 'reused'],
    [{ executions: [task, task] }, task.uuid],
    [{ executions: [task], count: 2 }, task.uuid],
    [{ executions: [task] }, task.uuid, '{'],
  ]) {
    await writeFile(join(dir, 'list'), JSON.stringify(list));
    if (snapshot) await writeFile(join(dir, 'sessions.json'), snapshot);
    await assert.rejects(promisify(execFile)(process.execPath, ['src/hive-manager/task/control.mjs', 'stop', target], { env }), /multiple|task records|snapshot/i);
    await assert.rejects(readFile(join(dir, 'calls')), { code: 'ENOENT' });
  }
});

test('task controls require receipts for the selected execution and distinguish cancellation from delivery', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'control-receipts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, HIVE_MIND_STATE_DIR: dir, PATH: dir + ':' + process.env.PATH };
  const task = { uuid: id(0), status: 'executing' };
  await writeFile(
    join(dir, '$'),
    `#!/bin/sh
case "$1" in
--list) echo '${JSON.stringify({ executions: [task] })}' ;;
--status|--stop) printf '%s' "$RESPONSE" ;;
*) exit 42 ;;
esac`,
    { mode: 0o700 }
  );
  const run = (action, RESPONSE) => promisify(execFile)(process.execPath, ['src/hive-manager/task/control.mjs', action, task.uuid, '--output-format', 'json'], { env: { ...env, RESPONSE } });
  const receipt = `executionControl\n  action stop\n  identifier ${task.uuid}\n  uuid ${task.uuid}\n  status signal-sent\n`;
  for (const response of ['', receipt.replaceAll(task.uuid, id(1)), receipt + '  uuid ' + id(2), receipt.replace('signal-sent', 'failed')]) {
    await assert.rejects(run('stop', response), err => err.code === 1 && /unconfirmed/i.test(err.stdout));
  }
  await assert.rejects(run('status', JSON.stringify({ ...task, uuid: id(1) })), err => err.code === 1 && /unconfirmed/i.test(err.stdout));
  const cancelled = JSON.parse((await run('stop', receipt.replace('signal-sent', 'recovery-cancelled'))).stdout);
  assert.equal(cancelled.delivered, false);
  assert.equal(cancelled.recoveryCancelled, true);
  assert.equal(JSON.parse((await run('stop', receipt)).stdout).delivered, true);
});

test('manager uses Docker receipts directly for a known execution without calling the history writer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'task-docker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, HIVE_MIND_STATE_DIR: dir, PATH: dir + ':' + process.env.PATH };
  const containerId = 'a'.repeat(64);
  const executions = [{ uuid: id(6), status: 'executing', command: 'fix ' + repo, options: { isolated: 'docker', sessionName: 'task', containerId } }];
  await writeFile(
    join(dir, '$'),
    `#!/bin/sh
[ "$1" = --list ] || exit 42
echo '${JSON.stringify({ executions })}'
`,
    { mode: 0o700 }
  );
  await writeFile(
    join(dir, 'docker'),
    `#!/bin/sh
case "$1" in
inspect) state=running
[ ! -e "${dir}/calls" ] || state=exited
printf '["${containerId}","/task","${id(6)}","first","%s",0,false]' "$state";;
kill) echo "$*" >>"${dir}/calls";;
cp|wait) exit 0;;
*) exit 42;;
esac
`,
    { mode: 0o700 }
  );
  const { stdout } = await promisify(execFile)(process.execPath, ['src/hive-manager/task/control.mjs', 'stop', id(6), '--output-format', 'json'], { env });
  const result = JSON.parse(stdout);
  assert.equal(result.delivered, true);
  assert.equal(result.exited, true);
  assert.equal((await readFile(join(dir, 'calls'), 'utf8')).trim(), 'kill --signal=TERM ' + containerId);
});
