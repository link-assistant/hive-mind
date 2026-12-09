/**
 * @hive-mind-test-suite default
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { sanitizeCredentialText } from '../src/credential-sanitization-core.lib.mjs';
import { classifyTaskFailure, groupTaskFailures, groupTaskFailuresBySignature, inspectTasks, withSessionContext } from '../src/hive-manager/index.mjs';
import { summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';
import { failureKind, isFailedAttempt } from '../src/hive-manager/task/lib/inspection.mjs';
import { credentialEnvironmentValues } from '../src/sensitive-data-sanitizer.lib.mjs';
import { findChildToolExit } from '../src/task-failure-signature.lib.mjs';

const cli = fileURLToPath(new URL('../src/hive-manager/cli.sh', import.meta.url));
const stoppedId = '42610000-0000-4000-a000-000000000001';
const failedId = '42610000-0000-4000-a000-000000000002';
const previousId = '42610000-0000-4000-a000-000000000003';
const startedAt = '2026-12-09T15:00:00.000Z';
const finishedAt = '2026-12-09T18:00:00.000Z';
const opaque = 'Zq7Lm2Xw9Rt4Vb8Nk3Hp6Jd1';
const interrupt = '⚠️  Session interrupted by user (CTRL+C)';
const claudeKilled = '❌ Claude command failed with exit code 137 (SIGKILL)';

const withEnv = async (env, fn) => {
  const saved = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
};

function fixture(t, tasks, sessions) {
  const cwd = mkdtempSync(join(tmpdir(), 'hive-4261-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const state = join(cwd, 'state');
  mkdirSync(state);
  if (sessions) writeFileSync(join(state, 'sessions.json'), JSON.stringify({ sessions }));
  writeFileSync(join(cwd, 'tasks.json'), JSON.stringify({ executions: tasks }));
  writeFileSync(join(cwd, '$'), '#!/bin/bash\nif [[ "$*" == "--list --output-format json" ]]; then cat tasks.json; else exit 91; fi\n', { mode: 0o700 });
  const env = { ...process.env, HOME: cwd, PATH: `${cwd}:${process.env.PATH}`, START_APP_FOLDER: join(cwd, 'start'), HIVE_MIND_STATE_DIR: state };
  const run = (args, overrides = {}) => {
    const result = spawnSync('bash', [cli, 'tasks', 'report', ...args], { cwd, env: { ...env, ...overrides }, timeout: 20000, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  };
  return { cwd, run };
}

const json = result => {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

// A pretty-printed Claude stream-json event, as solve logs it.
const assistantEvent = (id, text) => JSON.stringify({ type: 'assistant', message: { model: 'claude-test', id, type: 'message', role: 'assistant', content: [{ type: 'text', text }] }, session_id: 's' }, null, 2);

test('boolean, null and numeric environment flags never become known secrets', async () => {
  await withEnv({ HIVE_4261_FLAG_AUTH: 'false', HIVE_4261_OTHER_AUTH: 'true', HIVE_4261_TOKEN: '0', HIVE_4261_NULL_SECRET: 'null', HIVE_4261_API_KEY: `sk-${opaque}` }, () => {
    const values = credentialEnvironmentValues();
    for (const setting of ['false', 'true', '0', 'null']) assert.ok(!values.includes(setting), setting);
    assert.ok(values.includes(`sk-${opaque}`));
    const record = JSON.stringify({ bounded: false, noChanges: true, turns: 0, signature: null, key: `sk-${opaque}` }, null, 2);
    const output = sanitizeCredentialText(record);
    assert.doesNotMatch(output, /REDACTED/);
    assert.doesNotMatch(output, new RegExp(opaque));
    const parsed = JSON.parse(output);
    assert.deepEqual([parsed.bounded, parsed.noChanges, parsed.turns, parsed.signature], [false, true, 0, null]);
  });
});

test('tasks report --collect prints valid JSON while a credential-named flag is false', t => {
  const { cwd, run } = fixture(t, [{ uuid: failedId, status: 'executed', exitCode: 1, startTime: startedAt, endTime: finishedAt, logPath: 'run.log' }]);
  writeFileSync(join(cwd, 'run.log'), 'Exit Code: 1\n');
  const result = run(['--collect', failedId], { AGY_ADC_AUTH: 'false', HIVE_4261_FLAG_AUTH: 'true' });
  assert.doesNotMatch(result.stdout, /REDACTED/);
  const { evidence } = json(result);
  assert.equal(evidence.bounded, false);
  assert.equal(evidence.noChanges, false);
  assert.equal(evidence.possibleFalseSuccess, false);
});

test('an operator stop is neither a failure nor memory exhaustion, from every source', async t => {
  const base = { status: 'executed', exitCode: 137, oomKilled: true, memoryExhausted: true, startTime: startedAt, endTime: finishedAt, options: { isolated: 'docker' } };
  const recorded = { ...base, uuid: stoppedId, options: { ...base.options, stopRequestedAt: '2026-12-09T17:59:00.000Z' } };
  assert.equal(isFailedAttempt(recorded), false);
  assert.equal(failureKind(recorded), 'Stopped by operator');
  assert.equal(classifyTaskFailure(recorded, ''), undefined);
  // A stop requested after the attempt had ended did not cause its exit.
  const late = { ...recorded, options: { ...base.options, stopRequestedAt: '2026-12-09T18:30:00.000Z' } };
  assert.equal(isFailedAttempt(late), true);
  assert.equal(failureKind(late), 'Memory exhaustion');

  const plain = { ...base, uuid: failedId };
  const sessions = [{ sessionName: 'bot-session', sessionInfo: { executionUuid: failedId, stopRequestedByUser: true, command: 'solve', tool: 'claude' } }];
  const [fromSession] = withSessionContext([plain], sessions);
  assert.equal(fromSession.stopRequestedByUser, true);
  assert.deepEqual(fromSession.session, { command: 'solve', tool: 'claude' });
  assert.equal(isFailedAttempt(fromSession), false);
  assert.deepEqual(inspectTasks([fromSession]).counts, { running: 0, paused: 0, stopped: 1, succeeded: 0, failed: 0, unknown: 0 });
  assert.deepEqual(inspectTasks([recorded]).failures, []);
  assert.deepEqual(groupTaskFailures([recorded, fromSession]).groups, []);
  // Archived attempts are separate records, so the session stop marks only the latest.
  const resumed = { ...plain, attempt: { number: 2 }, attemptHistory: [{ number: 1, status: 'executed', exitCode: 1 }] };
  assert.deepEqual(
    groupTaskFailures(withSessionContext([resumed], sessions)).groups.map(({ exitCode, count }) => [exitCode, count]),
    [[1, 1]]
  );

  const logged = summarizeTaskEvidence({ available: true, bounded: false, text: `${claudeKilled}\nThe kernel OOM killer has killed 5 process(es)\n\n${interrupt}\n` }, plain);
  assert.equal(logged.stoppedByUser, true);
  assert.equal(logged.signature, undefined);
  const recovery = '[HIVE-MIND RECOVERY] {"kind":"container","attempt":1,"phase":"stopped","outerTerminal":true,"reason":"stopped-by-user"}';
  assert.equal(summarizeTaskEvidence({ available: true, text: `${recovery}\n` }, { ...plain, exitCode: 1 }).stoppedByUser, true);
  // A quoted marker inside tool output, or one before a normal exit 1, is not a stop.
  assert.equal(summarizeTaskEvidence({ available: true, text: `"output": "${interrupt}"\n` }, plain).stoppedByUser, undefined);
  assert.equal(summarizeTaskEvidence({ available: true, text: `${interrupt}\n` }, { ...plain, exitCode: 1 }).stoppedByUser, undefined);

  const directory = mkdtempSync(join(tmpdir(), 'hive-4261-log-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'stopped.log'), `${claudeKilled}\n${interrupt}\n`);
  assert.deepEqual((await groupTaskFailuresBySignature([{ ...plain, logPath: join(directory, 'stopped.log') }])).groups, []);
});

test('tasks report CLI uses sessions.json and the log to keep stopped tasks out of reports', t => {
  const stopped = { uuid: stoppedId, status: 'executed', exitCode: 137, oomKilled: true, startTime: startedAt, endTime: finishedAt, options: { isolated: 'docker' }, logPath: 'stopped.log' };
  const loggedOnly = { ...stopped, uuid: failedId };
  const { cwd, run } = fixture(t, [stopped, loggedOnly], { session: { executionUuid: stoppedId, stopRequestedByUser: true } });
  writeFileSync(join(cwd, 'stopped.log'), `${claudeKilled}\nThe kernel OOM killer has killed 5 process(es)\n${interrupt}\n`);
  const summary = json(run([]));
  assert.equal(summary.counts.stopped, 1);
  assert.deepEqual(
    summary.failures.map(({ id }) => id),
    [failedId]
  );
  assert.deepEqual(json(run(['--group', '--by-signature'])).groups, []);
  for (const id of [stoppedId, failedId]) {
    const preview = run(['--incident', id]);
    assert.equal(preview.status, 1);
    assert.match(preview.stderr, /stopped by an operator/);
  }
  assert.equal(json(run(['--collect', failedId])).evidence.stoppedByUser, true);
});

test('Claude, Agent and container OOM kills have signatures and Codex keeps its own', () => {
  const oom = 'The kernel OOM killer has killed 5 process(es)';
  assert.deepEqual(findChildToolExit(`Codex exited with exit code 1\n${claudeKilled}\n`), { tool: 'claude', exitCode: 137, signal: 'SIGKILL' });
  assert.equal(classifyTaskFailure({ exitCode: 1 }, `${claudeKilled}\n${oom}\n`), 'claude-oom');
  assert.equal(classifyTaskFailure({ exitCode: 1, oomKilled: true }, `${claudeKilled}\n`), 'claude-oom');
  assert.equal(classifyTaskFailure({ exitCode: 1, cgroupMemory: { oomKills: 2 } }, `${claudeKilled}\n`), 'claude-oom');
  assert.equal(classifyTaskFailure({ exitCode: 1 }, `Agent command failed with exit code 137\n${oom}\n`), 'agent-oom');
  assert.equal(classifyTaskFailure({ exitCode: 1, oomKilled: true }, 'Codex exited with exit code 137'), 'codex-oom');
  // Without memory evidence a SIGKILL is not called an OOM.
  assert.equal(classifyTaskFailure({ exitCode: 1 }, `${claudeKilled}\n`), undefined);

  assert.equal(classifyTaskFailure({ exitCode: 137, cgroupMemory: { oomKills: 1 } }, ''), 'container-oom');
  assert.equal(classifyTaskFailure({ exitCode: 137, options: { exitEvidence: { mainOom: true, daemonRestart: false } } }, ''), 'container-oom');
  assert.equal(classifyTaskFailure({ exitCode: 137, exitEvidence: { mainOom: true } }, ''), 'container-oom');
  assert.equal(classifyTaskFailure({ exitCode: 137, oomKilled: true, exitEvidence: { daemonRestart: true, mainOom: false } }, ''), undefined);
  assert.equal(classifyTaskFailure({ exitCode: 137 }, ''), undefined);
  // A latched oomKilled flag on a plain solve failure keeps the earlier result.
  assert.equal(classifyTaskFailure({ exitCode: 1, oomKilled: true }, '❌ AI session failed (tool_failure)'), undefined);
  assert.equal(classifyTaskFailure({ exitCode: 1 }, '❌ AI session failed (tool_failure)'), 'tool-failure');
});

test('Claude stream-json logs report turns and repeated assistant messages', () => {
  const events = [];
  for (let turn = 0; turn < 12; turn++) {
    // Claude streams one message as several events with the same id.
    events.push(assistantEvent(`msg_${turn}`, 'Checking the build again.'), assistantEvent(`msg_${turn}`, `Step ${turn}`));
  }
  const prefixed = events.join('\n').replace(/^/gm, '[2026-12-09T15:00:00.000Z] [INFO] ');
  const killed = summarizeTaskEvidence({ available: true, bounded: false, text: `${prefixed}\n` }, { exitCode: 1 });
  assert.equal(killed.turns, 12);
  assert.deepEqual(killed.repeatedMessages, [12]);

  const result = JSON.stringify({ type: 'result', subtype: 'success', num_turns: 40, result: 'done' }, null, 2);
  const finished = summarizeTaskEvidence({ available: true, bounded: false, text: `${events.slice(0, 4).join('\n')}\n${result}\n` }, { exitCode: 0 });
  assert.equal(finished.turns, 40);
  assert.equal(finished.possibleFalseSuccess, false);
  assert.deepEqual(finished.repeatedMessages, []);
  const compact = summarizeTaskEvidence({ available: true, text: `${JSON.stringify({ type: 'result', num_turns: 2 })}\n` }, { exitCode: 0 });
  assert.equal(compact.turns, 2);
  assert.equal(compact.possibleFalseSuccess, true);
});

test('incident bodies carry exit, memory, command and recovery context without the command line', t => {
  const task = {
    uuid: failedId,
    status: 'executed',
    exitCode: 1,
    command: 'solve https://example.invalid/private/issue/1 --tool claude --secret-option value',
    exitReason: 'exit code 1',
    startTime: startedAt,
    endTime: finishedAt,
    logPath: 'run.log',
    cgroupMemory: { limitBytes: 8 * 1024 ** 3, peakBytes: 8 * 1024 ** 3 - 1024 ** 2, oomEvents: 5, oomKills: 5 },
    options: { isolated: 'docker', exitEvidence: { daemonRestart: false, mainOom: false } },
  };
  const sessions = { session: { executionUuid: failedId, command: 'solve', tool: 'claude', previousExecutionUuids: [previousId, 'not-a-uuid'] } };
  const { cwd, run } = fixture(t, [task], sessions);
  const turns = [0, 1, 2].map(turn => assistantEvent(`msg_${turn}`, `Working ${turn}`)).join('\n');
  writeFileSync(join(cwd, 'run.log'), `${turns}\nRetry 1 in 10s (session preserved)\nReconnecting... waiting for network\n${claudeKilled}\nThe kernel OOM killer has killed 5 process(es)\n`);
  const { body } = json(run(['--incident', failedId]));
  assert.match(body, /Log signature `claude-oom`/);
  assert.match(body, /Ran command `solve`, tool `claude`/);
  assert.match(body, /Exit reason: exit code 1/);
  assert.match(body, /Child `claude` exited with code 137 \(SIGKILL\), reported as exit 1/);
  assert.match(body, /cgroup memory: limit 8\.0 GiB, peak 8\.0 GiB, OOM events 5, OOM kills 5/);
  assert.match(body, /Exit evidence: Docker daemon restart no, main process OOM no/);
  assert.match(body, /Log evidence: 3 turns, 1 retries, 1 reconnects/);
  assert.match(body, new RegExp(`Previous executions \`${previousId}\`\\n`));
  assert.doesNotMatch(body, /not-a-uuid|example\.invalid|secret-option|run\.log/);
});

test('the bot recovery stop line marks an operator stop, and a hostile line stays linear (CodeQL js/polynomial-redos)', async () => {
  const { loggedUserStop } = await import('../src/task-failure-signature.lib.mjs');
  const stopLine = '[HIVE-MIND RECOVERY] {"phase":"stopped","at":"2026-12-09T18:00:25Z","reason":"stopped-by-user"}';
  assert.equal(loggedUserStop({ exitCode: 1 }, `earlier output\n${stopLine}\nlater output`), true);
  assert.equal(loggedUserStop({ exitCode: 1 }, `prefix ${stopLine}`), false, 'the marker must start a line');
  assert.equal(loggedUserStop({ exitCode: 1 }, '[HIVE-MIND RECOVERY] {"phase":"stopped","reason":"oom"}\n"reason":"stopped-by-user"'), false, 'both keys must be on the same line');
  const hostile = `[HIVE-MIND RECOVERY] {${'"phase":"stopped"'.repeat(50_000)}`;
  const startedAt = performance.now();
  assert.equal(loggedUserStop({ exitCode: 1 }, hostile), false);
  assert.ok(performance.now() - startedAt < 1000, 'linear scan');
});
