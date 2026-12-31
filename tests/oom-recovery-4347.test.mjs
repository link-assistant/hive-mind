// @hive-mind-test-suite default,pr-essential
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodexTaskScopeAllocator, prepareCodexRolloutAliases, dockerCodexExecutionHome } from '../src/lib/agents/codex/task-scope.mjs';
import { claimPullRequest, recoveryBlocked, releaseBeforeAutoContinue } from '../src/recovery/ownership.mjs';
import { startKillRecoverySession } from '../src/lib/sessions/kill/resume.mjs';
import { getIsolationSessionState } from '../src/lib/sessions/monitor/isolation-state.mjs';
import { parseSessionStatusOutput } from '../src/lib/docker/isolation/parsers.mjs';
import { describeKillCause } from '../src/lib/sessions/kill/diagnostics.mjs';
import { findFatalMemoryMarker } from '../src/lib/runtime/child-exit.mjs';
import { buildToolErrorMessage } from '../src/lib.mjs';
import { reportRecoveryLifecycle } from '../src/lib/sessions/recovery-lifecycle.mjs';
import { announceKillOnPullRequest } from '../src/lib/sessions/monitor/kill-sections.mjs';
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
  await claimPullRequest(params);
  await assert.rejects(claimPullRequest({ ...params, owner: 'org' }), /Another solve/);
  // The rate-limit parent waits for another solve process on the same PR.
  await releaseBeforeAutoContinue();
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
  assert.match(tracked.recoveryContext.note, /Resume accepted \(docker-start\) in old/);
  assert.match(command, /--working-directory/);
  assert.ok(command.includes(dir));
  assert.match(command, /\.git/);
  // Run the actual shell handoff against a dirty checkout with a fake solve.
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  await fs.writeFile(join(dir, 'tracked'), 'before');
  git('add', 'tracked');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'init');
  await fs.writeFile(join(dir, 'tracked'), 'changed');
  await fs.writeFile(join(dir, 'new'), 'untracked');
  await fs.writeFile(join(dir, 'solve'), '#!/bin/sh\nset -eu\nwhile [ "$1" != --working-directory ]; do shift; done\ncd "$2"\ngit status --porcelain -- tracked new\n', { mode: 0o700 });
  const result = execFileSync('sh', ['-c', command], { env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8' });
  assert.match(result, / M tracked\n\?\? new/);
  assert.equal(tracked.containerName, 'old');
  assert.equal(tracked.sessionId, 'execution');
  const probes = [];
  const state = await getIsolationSessionState('execution', tracked, {
    runnerProvider: async () => ({
      isExecutingSessionStatus: () => true,
      querySessionStatus: async uuid => parseSessionStatusOutput(JSON.stringify({ uuid, status: 'executing', options: { isolated: 'docker', sessionName: 'old', sessionNameHistory: ['earlier'] }, processIds: { containerId: 'a'.repeat(64) } })),
      inspectDockerContainerState: async name => {
        probes.push(name);
        return name === 'old' ? 'removed' : 'running';
      },
    }),
  });
  assert.equal(state.running, true);
  assert.deepEqual(probes, ['old', 'a'.repeat(64)]);
  assert.match(await recoveryBlocked({ sessionName: 'execution', sessionInfo: tracked, runner: { listRunningDockerNames: async () => ['earlier-resume-2'] } }), /active/);
  assert.match(await recoveryBlocked({ sessionName: 'execution', sessionInfo: tracked, runner: { listRunningDockerNames: async () => ['old-resume-2'] } }), /active/);
  assert.match(await recoveryBlocked({ sessionName: 'execution', sessionInfo: tracked, runner, others: [{ url }] }), /tracking/);
  const issue = 'https://github.com/o/r/issues/42';
  assert.match(await recoveryBlocked({ sessionName: 'execution', sessionInfo: { ...tracked, resolvedIssueUrl: issue }, runner, others: [{ url: issue }] }), /tracking/);
});

test('a missing Docker name only confirms a stale execution after checking the whole container family', async () => {
  const info = { isolationBackend: 'docker', sessionId: 'original', startTime: new Date(0), sessionNameHistory: ['old'] };
  const query = live =>
    getIsolationSessionState('original', info, {
      runnerProvider: async () => ({
        querySessionStatus: async () => ({ exists: true, status: 'executing', oomKilled: true }),
        isExecutingSessionStatus: () => true,
        inspectDockerContainerState: async () => 'removed',
        listRunningDockerNames: async () => live,
        checkBackendSessionAlive: async () => false,
      }),
    });
  assert.equal((await query(['old-resume-2'])).running, true);
  assert.equal((await query(null)).running, true);
  const gone = await query([]);
  assert.equal(gone.running, false);
  assert.equal(gone.exitCode, 137);
});

test('a bounded log cannot turn a partial command into a heap abort or a quoted stop into an operator request', () => {
  const marker = 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';
  const tail = marker.padEnd(512 * 1024 - 3) + '"}}';
  assert.equal(findFatalMemoryMarker('{"item":{"command":"rg ' + tail), null);
  assert.equal(findFatalMemoryMarker('[STDERR] ' + marker)?.runtime, 'Node.js/V8');
  const quoted = '[2026-12-13T17:00:00.123Z] [STDOUT] Session interrupted (SIGTERM)';
  assert.equal(describeKillCause({ logText: quoted, exitCode: 137 }).stoppedByOperator, false);
});

test('historical tool output is neither a stop request nor a V8 abort', () => {
  const marker = 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';
  const quoted = JSON.stringify({ type: 'item.completed', command: 'rg ' + marker, content: 'Session interrupted by user (CTRL+C)\n' + marker });
  const killed = describeKillCause({ logText: quoted, exitCode: 137, oomKilled: true });
  assert.equal(killed.stoppedByOperator, false);
  assert.equal(killed.cause, 'out-of-memory');
  assert.equal(findFatalMemoryMarker(quoted), null);
  assert.equal(findFatalMemoryMarker(quoted + '\n' + marker).line, marker);
  const diagnosis = describeKillCause({ logText: quoted + '\n2026-12-17T14:55:14.960Z [2026-12-17T14:55:14.960Z] [ERROR] ❌ Claude command failed with exit code 137 (SIGKILL)', exitCode: 1, reportedCgroupMemory: { oomKills: 5 }, reportedMemoryExhausted: true, reportedExitReason: 'memory-exhaustion (v8-heap-limit)' });
  assert.equal(diagnosis.stoppedByOperator, false);
  assert.equal(diagnosis.cause, 'out-of-memory');
  assert.match(diagnosis.evidence.join(' '), /Claude exited 137 .*solve wrapper exited 1/);
  assert.doesNotMatch(JSON.stringify(diagnosis.evidence), /self-abort|v8-heap-limit/);
  assert.equal(buildToolErrorMessage({ exitCode: 137, lastMessage: 'Waiting for lint', toolLabel: 'Claude' }), 'Claude command failed with exit code 137 (SIGKILL)');
});

test('a late log upload cannot supersede the failure of attempt 1', async t => {
  const logPath = join(await temporary(t), 'session.log');
  await fs.writeFile(logPath, 'first');
  const bodies = [];
  const runCommand = async (_, args) => {
    const data = await fs.readFile(args[args.indexOf('--input') + 1], 'utf8');
    bodies.push(JSON.parse(data).body);
    return { code: 0, stdout: url + '#issuecomment-1' };
  };
  const info = { args: ['--attach-logs'], logPath, recoveryLifecycle: { kind: 'container', attempt: 1, commentUrl: url + '#issuecomment-1' }, recoveryContext: { diagnostics: 'Original solve / container exit: 1. Claude exited 137.' } };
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
  await attributeStops([task], [{ sessionInfo: { executionUuid: task.uuid, previousExecutionUuids: ['older'] } }]);
  assert.deepEqual(task.previousExecutionUuids, ['older']);
  const command = '{"type":"item.started","item":{"command":["sh","-c","pwd"]}}\n{"type":"item.completed","item":{"command":["sh","-c","pwd"]}}\n';
  assert.deepEqual(summarizeTaskEvidence({ available: true, text: command.repeat(20) }, task).repeatedCommands, [20]);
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

test('only unfinished interrupt uploads warrant a SIGKILL warning', () => {
  const warning = logText => describeKillCause({ logText, exitCode: 137, stopRequestedByUser: true }).evidence.join(' ');
  const start = '⚠️  Session interrupted (SIGTERM)\n[interrupt] +1ms auto-commit: done\n[interrupt] +2ms log-upload: start\n';
  assert.match(warning(start + 'x'.repeat(5000)), /cut off the log upload/);
  assert.doesNotMatch(warning(start + '[interrupt] +3ms log-upload: done'), /cut off|unconfirmed/);
  assert.doesNotMatch(warning('📎 Uploading log using gh-upload-log...\n📎 Failure log uploaded to PR #12 as comment'), /cut off/);
  assert.doesNotMatch(warning('{"type":"item.started","item":{"command":"rg gh-upload-log"}}'), /cut off/);
});

test('nested commands in tool results are not executions', () => {
  const text = '{"type":"item.completed","item":{"type":"mcp_tool_call","result":{"command":"quoted"}}}\n'.repeat(20);
  assert.deepEqual(summarizeTaskEvidence({ available: true, text }, { exitCode: 0 }).repeatedCommands, []);
});

test('a launcher quoting a prefixed Codex event cannot turn a kill into a V8 failure', () => {
  const reportedMemoryExhaustedReason = '[2026-12-13T17:00:00.123Z] [STDOUT] {"type":"item.started","item":{"command":"rg JavaScript heap out of memory"}}';
  const diagnosis = describeKillCause({ exitCode: 137, reportedMemoryExhausted: true, reportedMemoryExhaustedReason, reportedExitReason: 'memory-exhaustion (v8-heap-limit)' });
  assert.equal(diagnosis.cause, 'forced-kill');
  assert.doesNotMatch(diagnosis.evidence.join(' '), /JavaScript heap|v8-heap-limit/);
  const task = { exitCode: 137, memoryExhausted: true, memoryExhaustedReason: reportedMemoryExhaustedReason, exitReason: 'memory-exhaustion (v8-heap-limit)' };
  assert.equal(summarizeTaskEvidence({ available: true }, task).signature, undefined);
  assert.equal(summarizeTaskEvidence({ available: true }, { ...task, oomKilled: true }).signature, 'cgroup-oom');
});

test('a stale after_clone reading cannot contradict the later cgroup watcher', () => {
  const logText = '📈 [RESOURCES] phase=after_clone ts=2026-12-13T15%3A22%3A22.427Z memTotalBytes=12541464576 memAvailableBytes=10302066688 memUsedBytes=2239397888 cgroupVersion=2 cgroupMemLimitBytes=3135365120 cgroupMemCurrentBytes=394149888 cgroupMemPeakBytes=1204621312 cgroupOomEvents=0 cgroupOomKills=0';
  const diagnosis = describeKillCause({ logText, exitCode: 137, oomKilled: true, reportedCgroupMemory: { limitBytes: 3135365120, peakBytes: 3135606784, oomKills: 5, oomEvents: 16 } });
  const report = [diagnosis.summary, ...diagnosis.evidence].join(' ');
  assert.match(report, /15:22:22.427Z .*after_clone/);
  assert.match(report, /watcher.*5 process.*oom=16/);
  assert.doesNotMatch(report, /session-end|oom=0|0 process/);
});

test('an older allocation cannot remove a replacement at the same task path', async t => {
  const home = await temporary(t);
  const baseCodexHome = join(home, '.codex');
  const executionHome = dockerCodexExecutionHome(home);
  const old = createCodexTaskScopeAllocator({ executionHome });
  await old.createScope({ baseCodexHome });
  const next = createCodexTaskScopeAllocator({ executionHome });
  await next.createScope({ baseCodexHome });
  await fs.writeFile(join(executionHome, 'config.toml'), 'current');
  await assert.rejects(old.dispose(), /replaced/);
  assert.equal(await fs.readFile(join(executionHome, 'config.toml'), 'utf8'), 'current');
  await next.dispose();
});
