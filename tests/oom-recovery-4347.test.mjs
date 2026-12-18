/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodexTaskScopeAllocator, prepareCodexRolloutAliases, dockerCodexExecutionHome } from '../src/codex-task-scope.lib.mjs';
import { claimPullRequest, recoveryBlocked } from '../src/recovery/ownership.mjs';
import { startKillRecoverySession } from '../src/session-kill-resume.lib.mjs';
import { getIsolationSessionState } from '../src/session-monitor.isolation-state.lib.mjs';
import { describeKillCause } from '../src/session-kill-diagnostics.lib.mjs';
import { findFatalMemoryMarker } from '../src/child-exit.lib.mjs';
import { buildToolErrorMessage } from '../src/lib.mjs';
import { reportRecoveryLifecycle } from '../src/session-recovery-lifecycle.lib.mjs';
import { announceKillOnPullRequest } from '../src/session-monitor.kill-sections.lib.mjs';
import { summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';
import { inspectTasks, groupTaskFailures, attributeStops } from '../src/hive-manager/task/lib/inspection.mjs';

async function temporary(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'oom-4347-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('interrupted private Codex scope is isolated and an unsafe alias is refused', async t => {
  const home = await temporary(t);
  const baseCodexHome = join(home, '.codex');
  const executionHome = dockerCodexExecutionHome(home);
  const allocate = () => createCodexTaskScopeAllocator({ executionHome }).createScope({ baseCodexHome });
  await allocate();
  await prepareCodexRolloutAliases(home, baseCodexHome);
  await fs.writeFile(join(executionHome, 'config.toml'), 'interrupted');
  assert.equal(await allocate(), executionHome);
  assert.deepEqual(await fs.readdir(executionHome), []);
  await fs.symlink(home, join(executionHome, 'sessions'));
  await assert.rejects(allocate, /unsafe/);
  assert.equal(await fs.readlink(join(executionHome, 'sessions')), home);
});

test('same PR cannot be claimed twice, even via different casing', { skip: process.platform !== 'linux' }, async t => {
  const params = { owner: 'Org', repo: 'repo', prNumber: 58, directory: await temporary(t) };
  const release = await claimPullRequest(params);
  await assert.rejects(claimPullRequest({ ...params, owner: 'org' }), /Another solve/);
  await release();
  await (
    await claimPullRequest(params)
  )();
});

const url = 'https://github.com/o/r/pull/58';
test('docker-start keeps the original checkout and probes its real container across monitor ticks', async t => {
  const dir = await temporary(t);
  const logPath = join(dir, 'solve.log');
  await fs.writeFile(logPath, '[2026-12-16T17:00:00Z] [INFO] Creating temporary directory: ' + dir + '\n');
  const sessionInfo = { url, logPath, command: 'solve', sessionId: 'old', executionUuid: 'execution', isolationBackend: 'docker', args: [url] };
  let tracked, command;
  const runner = {
    generateSessionId: () => assert.fail('duplicate'),
    executeWithIsolation: () => assert.fail('duplicate'),
    listRunningDockerNames: async () => [],
    checkDockerContainerExists: async name => name === 'old',
    inspectDockerTaskLaunch: async () => ({ commandHandoff: true }),
    resumeIsolatedSession: async (id, options) => {
      command = options.command;
      return { success: true, sessionName: 'old', mode: 'docker-start', uuid: id };
    },
  };
  const recovery = await startKillRecoverySession({
    sessionName: 'old',
    sessionInfo,
    runner,
    trackSession: (id, info) => {
      tracked = info;
    },
    sleep: async () => {},
    plan: { shouldResume: true, attempt: 1, maxAttempts: 3, lastSessionId: 'thread', command: { binary: 'solve', args: [url, '--resume', 'thread'] } },
  });
  assert.equal(recovery.resumed, true);
  assert.match(command, /--working-directory/);
  assert.ok(command.includes(dir));
  assert.match(command, /\.git/);
  assert.equal(tracked.containerName, 'old');
  assert.equal(tracked.sessionId, 'execution');
  const probes = [];
  const state = await getIsolationSessionState('execution', tracked, {
    runnerProvider: async () => ({
      isExecutingSessionStatus: () => true,
      querySessionStatus: async uuid => ({ uuid, status: 'executing', exists: true, processIds: { containerId: 'physical' } }),
      inspectDockerContainerState: async name => {
        probes.push(name);
        return name === 'old' ? 'removed' : 'running';
      },
    }),
  });
  assert.equal(state.running, true);
  assert.deepEqual(probes, ['old', 'physical']);
  assert.match(await recoveryBlocked({ sessionName: 'execution', sessionInfo: tracked, runner: { listRunningDockerNames: async () => ['old-resume-2'] } }), /active/);
  assert.match(await recoveryBlocked({ sessionName: 'execution', sessionInfo: tracked, runner, others: [{ url }] }), /tracking/);
});

test('historical tool output is neither a stop request nor a V8 abort', () => {
  const marker = 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';
  const quoted = JSON.stringify({ type: 'item.completed', command: 'rg ' + marker, content: 'Session interrupted by user (CTRL+C)\n' + marker });
  assert.equal(findFatalMemoryMarker(quoted), null);
  assert.equal(findFatalMemoryMarker(quoted + '\n' + marker).line, marker);
  const diagnosis = describeKillCause({ logText: quoted + '\n❌ Claude command failed with exit code 137 (SIGKILL)', exitCode: 1, reportedCgroupMemory: { oomKills: 5 }, reportedMemoryExhausted: true, reportedExitReason: 'memory-exhaustion (v8-heap-limit)' });
  assert.equal(diagnosis.stoppedByOperator, false);
  assert.equal(diagnosis.cause, 'out-of-memory');
  assert.match(diagnosis.evidence.join(' '), /Claude exited 137 .*solve wrapper exited 1/);
  assert.doesNotMatch(JSON.stringify(diagnosis.evidence), /self-abort|v8-heap-limit/);
  assert.equal(buildToolErrorMessage({ exitCode: 137, lastMessage: 'Waiting for lint', toolLabel: 'Claude' }), 'Claude command failed with exit code 137 (SIGKILL)');
});

test('a late log upload cannot supersede the failure of attempt 1', async () => {
  const bodies = [];
  const runCommand = async (_, args) => {
    const data = await fs.readFile(args[args.indexOf('--input') + 1], 'utf8');
    bodies.push(JSON.parse(data).body);
    return { code: 0, stdout: url + '#issuecomment-1' };
  };
  const info = { args: ['--attach-logs'], logPath: '/nonexistent/4347', recoveryLifecycle: { kind: 'container', attempt: 1, commentUrl: url + '#issuecomment-1' }, recoveryContext: { diagnostics: 'Original solve / container exit: 1. Claude exited 137.' } };
  const sent = await announceKillOnPullRequest({
    pullRequestUrl: url,
    sessionName: 'old',
    sessionInfo: info,
    resumed: true,
    runCommand,
    attachLog: async options => {
      assert.equal(options.monitoringContinues, true);
      await reportRecoveryLifecycle({ sessionInfo: { ...info, logPath: null }, sessionName: 'next', running: false, exitCode: 127, options: { runCommand }, pullRequestUrl: url });
      return true;
    },
  });
  assert.equal(sent.logUploaded, true);
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /Recovery attempt failed \(attempt 1\)[\s\S]*code 127[\s\S]*No replacement session[\s\S]*Claude exited 137/);
  assert.doesNotMatch(bodies[0], /pending|was started/);
});

test('manager preserves prior OOM evidence even after failure or stop of a retry', async t => {
  const task = { uuid: 'id', status: 'executed', exitCode: 1, attempt: { number: 2, logOffset: 0 }, attemptHistory: [{ number: 1, exitCode: 137, exitEvidence: { mainOom: true }, exitReason: 'memory-exhaustion (cgroup-oom-killer)' }] };
  assert.deepEqual(
    inspectTasks([task], { limit: 1 }).failures.map(a => [a.attempt, a.memoryExhausted]),
    [
      [2, false],
      [1, true],
    ]
  );
  task.exitCode = 137;
  task.oomKilled = true;
  task.logPath = join(await temporary(t), 'attempt.log');
  await fs.writeFile(task.logPath, '⚠️  Session interrupted by user (CTRL+C)\n');
  await attributeStops([task]);
  assert.equal(inspectTasks([task]).counts.stopped, 1);
  assert.equal(groupTaskFailures([task]).groups[0].count, 1);
  assert.equal(inspectTasks([task]).failures[0].attempt, 1);
  const stream = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Retrying' }] } }) + '\n';
  const evidence = summarizeTaskEvidence({ available: true, text: stream.repeat(10) + '❌ Claude command failed with exit code 137' }, { exitCode: 1, oomKilled: true });
  assert.equal(evidence.turns, 10);
  assert.deepEqual(evidence.repeatedMessages, [10]);
  assert.equal(evidence.signature, 'claude-oom');
  assert.equal(summarizeTaskEvidence({ available: true, text: '{"type":"turn.started"}\n{"type":"turn.completed"}' }, task).turns, 1);
});
