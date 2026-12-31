/** @hive-mind-test-suite default */
import { withEditReceipt } from './helpers/telegram-receipt.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { readLaunchFailedEvents } from '../src/lib/sessions/store.mjs';
import { summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';

test('recover-queue preserves 14 IDs, repository targets and distinct options-first commands', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'preview-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const start = '[VERBOSE] /queue: SolveQueue initialized with separate tool queues';
  const lines = [start];
  for (let i = 0; i < 14; i++) {
    const url = 'https://github.com/org/r_' + i + (i < 5 ? '/issues/7' : '');
    lines.push('[VERBOSE] /fix raw text: /fix —update-all-dependencies ' + url, '[VERBOSE] /queue: Enqueued: [solve-' + i + '] ' + url + ' (queued) to codex queue');
  }
  const file = join(dir, 'prev');
  await writeFile(file, lines.join('\n'));
  const current = join(dir, 'current');
  await writeFile(current, [start, lines[27].replaceAll('fix', 'solve'), lines[28].replace('solve-13', 'solve-new')].join('\n'));
  const preview = JSON.parse(execFileSync(process.execPath, ['src/hive-manager/task/recover-queue.mjs', '--previous', file, '--current', current, '--include-commands']));
  assert.equal(preview.pending.length, 14);
  assert.match(preview.pending[13].command, /^\/fix —update/);
});

test('cleanup preserves execution, failure date, and original exit', async () => {
  const log = [
    { type: 'track', sessionName: 'one', sessionInfo: { completionExitCode: 1, executionUuid: 'exec', completionStatus: 'failed', completionNotifiedAt: 'original' } },
    { type: 'complete', sessionName: 'one', ts: 'later', status: 'launch-failed', reason: 'retained-container-removed' },
    { type: 'complete', sessionName: 'two', status: 'launch-failed', reason: 'Shared tool storage preparation failed' },
  ];
  const [removed, launch] = await readLaunchFailedEvents({ fsImpl: { promises: { readFile: async () => log.map(e => JSON.stringify(e)).join('\n') } } });
  assert.deepEqual([removed.status, removed.exitCode, removed.executionUuid, removed.ts, removed.cleanupAt], ['failed', 1, 'exec', 'original', 'later']);
  assert.equal(launch.status, 'launch-failed');
});
test('short confirmed success and duplicate retry lines', () => {
  const evidence = summarizeTaskEvidence({ available: true, text: '{"type":"turn.started"}\nresponses_retry: retrying response stream\nresponses_retry: retrying response stream\n[HIVE-MIND SOLVE] {"phase":"finished","decision":"success","reason":"auto-merged"}' }, { exitCode: 0 });
  assert.equal(evidence.possibleFalseSuccess, false);
  assert.equal(evidence.providerRetries, 1);
});

import { auditSegment, auditAttempts } from '../src/hive-manager/task/lib/incident-audit.mjs';
test('audit covers verbose and structured bot logs and classifies incident excerpts without leaking their contents', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'audit-4446-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lines = ['Operator authentication change could not be reconciled. stage=reconcile code=EINVAL', 'Operator authentication reconciliation recovered', 'execution status query failed (Process killed with SIGTERM)', 'execution /solve rejected: chat is stopped', 'Could not safely detect initial commit to revert', "the 'pre-commit' tool is not installed", 'browser_navigate failed Error: net::ERR_TIMED_OUT', 'analytics delivery failed', 'getChatMemberCount failed (no code): SECRET'];
  await writeFile(join(dir, 'hive-telegram-bot.log'), lines.join('\n'));
  await writeFile(join(dir, 'telegram-bot.log'), 'execution editMessageText failed (400): message is not modified');
  await writeFile(join(dir, 'hive-telegram-bot.log.1'), 'getUpdates retry in 250ms');
  const audit = await auditAttempts([{ uuid: 'execution', exitCode: 0 }], dir);
  assert.equal(audit.coverage.botLogs, 3);
  assert.deepEqual(audit.bot.find(log => log.observations?.provider).observations, { provider: 1, recovered: 1, monitoring: 1, expectedSkip: 1, history: 1, configuration: 1, tools: 1, telemetry: 1, membership: 1 });
  assert.equal(audit.attempts[0].bot.length, 2);
  assert.equal(audit.attempts[0].outcome, 'succeeded');
  assert.doesNotMatch(JSON.stringify(audit), /SECRET/);
});

test('journal reports missing, malformed and truncated coverage separately from a clean history', async () => {
  const read = async readFile => {
    const coverage = {};
    await readLaunchFailedEvents({ coverage, limit: 1, fsImpl: { promises: { readFile } } });
    return coverage;
  };
  const failed = JSON.stringify({ type: 'complete', sessionName: 'one', status: 'failed', exitCode: 5 });
  assert.deepEqual(await read(async () => [failed, '{', failed].join('\n')), { state: 'partial', malformed: 1, omitted: 1 });
  assert.deepEqual(await read(async () => ''), { state: 'available', malformed: 0, omitted: 0 });
  assert.deepEqual(await read(async () => Promise.reject(Object.assign(new Error('SECRET'), { code: 'ENOENT' }))), { state: 'missing' });
});

test('bounded audit separates warnings and missing evidence from execution outcomes', async () => {
  const log = auditSegment({ available: true, bounded: true, text: 'playwright failed SECRET\nplaywright failed SECRET\nmessage is not modified\nresponses_retry: retrying response stream' }, 'worker');
  assert.deepEqual(log.observations, { tools: 1, expectedSkip: 1, transportRetry: 1 });
  assert.equal(log.repeated, 1);
  assert.doesNotMatch(JSON.stringify(log), /SECRET/);
  const { attempts } = await auditAttempts([{ uuid: 'execution', options: { sessionName: 'session' }, attemptHistory: [{ number: 1, exitCode: 1 }], exitCode: 0 }], '/nonexistent');
  assert.deepEqual(
    attempts.map(a => a.outcome),
    ['failed then recovered', 'succeeded']
  );
  assert.equal(attempts[0].coverage, 'missing or unreadable');
});

import { activeFollowers, isFollowed, reconcileInstalled, reconcileWatchers } from '../src/lib/docker/isolation/resume-watchers.mjs';
import { mkdir, symlink } from 'node:fs/promises';
test('bot restart keeps an existing detached watcher with a matching task log', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'watcher-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pid = join(dir, '234');
  await mkdir(join(pid, 'fd'), { recursive: true });
  await writeFile(join(pid, 'comm'), 'docker\n');
  await writeFile(join(pid, 'cmdline'), ['docker', 'logs', '-f', 'session', ''].join('\0'));
  await symlink('/logs/execution.log', join(pid, 'fd/1'));
  const watchers = await activeFollowers(dir);
  const task = { options: { isolated: 'docker', sessionName: 'session' }, logPath: '/logs/execution.log' };
  assert.equal(isFollowed(task, watchers), true);
  assert.equal(isFollowed({ ...task, logPath: '/other' }, watchers), false);
  assert.equal(isFollowed(task, new Map()), false);
});

test('wrapper exit and execution UUID survive the pre-launch journal join', async () => {
  const record = { type: 'complete', sessionName: 'wrapper', status: 'launch-failed', exitCode: 124, executionUuid: 'attempt', reason: 'Stage gate (ETIMEDOUT)' };
  const [row] = await readLaunchFailedEvents({ fsImpl: { promises: { readFile: async () => JSON.stringify(record) } } });
  assert.deepEqual([row.status, row.executionUuid, row.exitCode, row.reason], ['launch-failed', 'attempt', 124, record.reason]);
});

import { joinHistory } from '../src/hive-manager/task/health.mjs';
import { joinBot } from '../src/hive-manager/task/lib/incident-audit.mjs';
import { recordResource, resourceHealth } from '../src/lib/resources/health.mjs';
test('journal metadata joins execution without publishing raw paths or replacing exit', () => {
  const [row] = joinHistory([{ execution: 'e1', exitCode: 0 }], [{ executionUuid: 'e1', exitCode: 124, reason: 'SECRET Stage gate (ETIMEDOUT), cleanup verified, retryable true.' }]);
  assert.equal(row.exitCode, 0);
  assert.equal(row.history[0].exitCode, 124);
  assert.equal(row.history[0].stage, 'gate');
  assert.doesNotMatch(JSON.stringify(row), /SECRET/);
});
test('bot observations join only unambiguous attempts', () => {
  const attempts = [1, 2].map(attempt => ({ attempt, execution: 'uuid' }));
  joinBot({ available: true, text: 'uuid attempt 2 sendMessage failed SECRET\nuuid attempt 2 sendMessage failed SECRET\nuuid sendMessage failed\nuuid attempt 2 getUpdates accepted after 2 retries' }, attempts);
  assert.equal(attempts[0].bot, undefined);
  assert.deepEqual(attempts[1].bot[0].observations, { delivery: 1, recovered: 1 });
  assert.doesNotMatch(JSON.stringify(attempts), /SECRET/);
});
test('repeated probe failures count one outage and expose recovery', () => {
  for (const error of [new Error('SECRET'), new Error('SECRET'), null]) recordResource('host', 'df /SECRET', error, false, 100);
  const sample = resourceHealth().find(r => r.scope === 'host' && r.kind === 'filesystem');
  assert.equal(sample.failures, 2);
  assert.equal(sample.incidents, 1);
  assert.equal(sample.lastSuccess, 100);
  assert.doesNotMatch(JSON.stringify(sample), /SECRET/);
});

import { createBotStateStore } from '../src/lib/telegram/state/state-store.mjs';
import { snapshotTasks, restoreQueuedTasks } from '../src/lib/telegram/state/instance-state.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';
import { openIntake } from '../src/lib/telegram/state/intake.mjs';

test('two bot restarts edit all 14 original cards and skip a cancellation and a launched worker even with a stale snapshot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'restore-4446-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = createBotStateStore({ dir, env: { HIVE_MIND_CLINK: 'off' }, log: () => {} });
  let receipts = await openIntake(dir);
  t.after(() => receipts.close());
  const edits = [];
  const cards = [];
  const telegram = {
    restoreReceipt: id => receipts.restore(10, id),
    reconcileReceipts: tasks => receipts.reconcile(10, tasks),
    editMessageText: withEditReceipt(async (chat, message, _, text) => {
      edits.push([chat, message]);
      cards.push(text);
    }),
  };
  const original = new SolveQueue({ autoStart: false });
  for (let i = 0; i < 14; i++) {
    const url = 'https://github.com/org/r_' + i + (i < 5 ? '/issues/7' : '');
    const command = i < 5 ? 'solve' : 'fix';
    const message = { chat: { id: -100 }, message_thread_id: 17 + i, from: { id: 3 }, message_id: i + 1, text: '/' + command + ' --tool codex ' + url, date: 100 };
    const update = { update_id: 100 + i, message };
    receipts.capture(10, [update]);
    const intake = receipts.begin(10, update);
    assert.ok(intake.claim());
    const item = original.enqueue({ id: 'task-' + i, command, tool: 'codex', url, args: ['--tool', 'codex', url], ctx: { telegram, message, chat: message.chat, from: message.from, intake } });
    item.messageInfo = { chatId: -100, messageId: 200 + i, messageThreadId: 17 + i };
  }
  await state.update(draft => {
    draft.tasks = snapshotTasks({ queue: original });
    // Older snapshots can lack the formatted request block.
    for (const task of Object.values(draft.tasks)) delete task.infoBlock;
  });
  const restore = async () => {
    receipts.close();
    receipts = await openIntake(dir);
    const queue = new SolveQueue({ autoStart: false });
    queue.canStartCommand = async () => ({ canStart: false, reason: 'Quota unavailable' });
    const { restored } = await restoreQueuedTasks({ tasks: (await state.read()).state.tasks, queue, telegram });
    return { queue, restored };
  };
  const { queue, restored } = await restore();
  assert.equal(restored.length, 14);
  for (const item of restored) {
    const prior = original.queues.codex.find(candidate => candidate.id === item.id);
    assert.deepEqual(item.args, prior.args);
    assert.deepEqual(item.messageInfo, prior.messageInfo);
    assert.equal(item.command, prior.command);
  }
  await queue.updateAllWaitingItems();
  assert.deepEqual(
    edits,
    original.queues.codex.map(item => [-100, item.messageInfo.messageId])
  );
  for (const [i, card] of cards.entries()) {
    assert.doesNotMatch(card, /undefined/);
    assert.ok(card.includes(restored[i].url.replace('_', '\\_')));
  }
  assert.ok(queue.cancel(restored[0].id));
  const launched = restored[1];
  assert.ok(launched.ctx.intake.reserve(launched.id));
  launched.ctx.intake.launch('started');
  const again = await restore();
  assert.deepEqual(
    again.restored.map(item => item.id),
    restored.slice(2).map(item => item.id)
  );
});

function auditEnv(dir) {
  // Retain the runtime package cache while isolating every incident store.
  return { HOME: process.env.HOME, PATH: process.env.PATH, CODEX_AUTH_HOME: dir, DOCKER_HOST: 'unix://' + join(dir, 'absent.sock'), START_APP_FOLDER: dir, HIVE_MIND_LOG_DIR: dir, HIVE_MIND_STATE_DIR: dir, HIVE_MIND_CLINK: 'off' };
}

function readManagerAudit(dir) {
  const env = auditEnv(dir);
  return JSON.parse(execFileSync(process.execPath, ['src/hive-manager/task/health.mjs', '--audit'], { env }));
}

test('audit distinguishes a missing execution store from an empty or unreadable one', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'execution-4446-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(readManagerAudit(dir).audit.coverage.executionStore, 'missing');
  await writeFile(join(dir, 'executions.lino'), '[]');
  assert.equal(readManagerAudit(dir).audit.coverage.executionStore, 'available');
  await writeFile(join(dir, 'executions.lino'), '{"private":"SECRET"}');
  const invalid = readManagerAudit(dir);
  assert.equal(invalid.audit.coverage.executionStore, 'unreadable');
  assert.doesNotMatch(JSON.stringify(invalid), /SECRET/);
});

test('manager ages quota data on read and keeps a bounded, redacted provider timeline across bot restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quota-history-4446-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createBotStateStore({ dir, env: { HIVE_MIND_CLINK: 'off' }, log: () => {} });
  const { createBotInstanceState } = await import('../src/lib/telegram/state/instance-state.mjs');
  const { recordSample } = await import('../src/lib/limits/sample-health.mjs');
  const start = Date.now() - 120000;
  for (let i = 0; i < 20; i++) recordSample('codex', { success: true, usage: { allModels: { percentage: i } } }, { generation: 1, checkedAt: start + i });
  recordSample('codex', { success: false, storage: true, cause: 'transient', error: 'SECRET' }, { generation: 2, checkedAt: start + 21 });
  const routed = { success: false, failureKind: 'temporary' };
  recordSample('claude', routed, { source: 'router', checkedAt: start });
  recordSample('claude', routed, { source: 'router', checkedAt: start + 1 });
  recordSample('claude', { success: true }, { source: 'router', checkedAt: start });
  const bot = createBotInstanceState({ store, log: () => {} });
  await bot.start({});
  await bot.stop();
  const previous = (await store.read()).state;
  const health = JSON.parse(previous.instance.health);
  assert.deepEqual(
    health.providerHistory.claude.map(row => row.failure),
    ['temporary', null]
  );
  assert.equal(health.providerHistory.codex.length, 16);
  assert.equal(health.providerHistory.codex.at(-2).weeklyPercent, 19);
  assert.equal(health.providerHistory.codex.at(-1).failure, 'transient');
  Object.assign(health.providerHistory.codex.at(-1), { source: 'SECRET', error: 'SECRET', generation: 'SECRET' });
  await store.update(draft => {
    draft.instance.health = JSON.stringify(health);
    return draft;
  });
  // A new process has no in-memory reports. The old failure must appear
  // only in its saved timeline and must never become an admission result.
  const restart = `
    import { createBotInstanceState } from './src/lib/telegram/state/instance-state.mjs';
    import { recordSample, sampleHealth } from './src/lib/limits/sample-health.mjs';
    const start = Number(process.env.SAMPLE_AT);
    const bot = createBotInstanceState({ now: () => start + 23, log: () => {} });
    await bot.start({});
    if (sampleHealth().codex) throw new Error('historical sample became live');
    recordSample('codex', { success: true, usage: { allModels: { percentage: 23 } } }, { generation: 1, checkedAt: start + 22, until: start + 1000 });
    await bot.stop();
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', restart], { env: { ...auditEnv(dir), SAMPLE_AT: String(start) } });
  const { probes } = readManagerAudit(dir);
  assert.equal(probes.providerHistory.codex.length, 16);
  assert.equal(probes.providerHistory.codex.at(-2).failure, 'transient');
  assert.equal(probes.providers.codex.weeklyPercent, 23);
  assert.ok(probes.providers.codex.ageMs >= 119000);
  assert.equal(probes.providers.codex.expired, true);
  assert.doesNotMatch(JSON.stringify(probes), /SECRET/);
});

test('only the latest valid terminal assessment records a solver observation, including Docker log prefixes', () => {
  const at = '2026-12-25T22:02:35.741Z';
  const solve = event => at + ' [INFO] [HIVE-MIND SOLVE] ' + JSON.stringify(event);
  const success = { phase: 'finished', decision: 'success', reason: 'mergeable', at };
  const check = text => summarizeTaskEvidence({ available: true, text: '{"type":"turn.started"}\n' + text }, { exitCode: 0 });
  for (const marker of [solve(success), solve({ phase: 'finished', decision: 'success', reason: 'merged' })]) {
    const observation = check(marker);
    assert.equal(observation.confirmedSuccess, undefined);
    assert.equal(observation.solverSuccess, true);
    assert.equal(observation.possibleFalseSuccess, false);
    assert.equal(observation.incompleteEvidence, true);
  }
  assert.equal(check(solve({ ...success, phase: 'watch' }).slice(at.length + 1)).possibleFalseSuccess, true);
  assert.equal(check(solve({ ...success, at: '2026-12-25T22:03:00Z', decision: 'held' }) + '\n' + solve(success)).possibleFalseSuccess, true);
  assert.equal(check('[HIVE-MIND SOLVE] {"decision":"success","reason":"mergeable"').possibleFalseSuccess, true);
  const retry = '[2026-12-26T13:00:00Z] [WARN] codex_core::responses_retry: retrying response stream';
  assert.equal(check(retry + '\n' + retry).providerRetries, 1);
});

test('audit attributes repeated tool output to a command, its exit and a later matching pass', () => {
  const event = (id, command, exitCode, output) => JSON.stringify({ type: 'item.completed', item: { id, type: 'command_execution', command, exit_code: exitCode, aggregated_output: output } });
  const failed = event('item_1', 'test SECRET', 1, 'Cannot find package SECRET');
  const lines = [failed, failed, event('item_2', 'another', 2, 'Fatal: Compilation aborted'), event('item_3', 'test SECRET', 0, 'passed'), JSON.stringify({ type: 'item.completed', item: { id: '4', type: 'agent_message', text: 'Cannot find package SECRET' } }), 'analytics delivery failed', 'Codex public pricing estimate unavailable', 'failed to refresh available models: request timed out', 'policy rejection', 'ignored protocol echo', 'goal conflict', 'empty final message', 'Warning: truncated output', 'Playwright MCP probe: playwright rows=0', 'Playwright MCP registration succeeded and is now connected', 'browser_navigate failed Error: net::ERR_TIMED_OUT'];
  const segment = auditSegment({ available: true, text: lines.join('\n') }, 'worker');
  assert.equal(segment.repeated, 1);
  assert.deepEqual(
    segment.commands.map(c => [c.line, c.exitCode, c.laterPassLine]),
    [
      [1, 1, 4],
      [3, 2, undefined],
    ]
  );
  assert.deepEqual(segment.commands[0].signals, ['missingTool']);
  assert.deepEqual(segment.commands[1].signals, ['compiler']);
  assert.equal(segment.observations.command, 2);
  for (const key of ['pricing', 'analytics', 'modelRefresh', 'policy', 'echo', 'goalConflict', 'emptyFinal', 'truncation', 'emptyProbe', 'registration', 'browserFailure']) assert.equal(segment.signals[key], 1, key);
  assert.doesNotMatch(JSON.stringify(segment), /SECRET/);
});

test('a structured bot attempt joins the original session, without promoting a stop or expired log to success', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'attempts-4446-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const line = '2026 INFO  EVENT session_failure {"executionUuid":"record","attempt":1,"reason":"sendMessage failed SECRET"}';
  await writeFile(join(dir, 'telegram-bot.log'), line);
  await writeFile(join(dir, 'telegram-bot.log.1'), line);
  const audit = await auditAttempts(
    [
      { uuid: 'record', options: { sessionName: 'second' }, status: 'stopped', exitCode: 0, attemptHistory: [{ number: 1, sessionName: 'first', exitCode: 1 }] },
      { uuid: 'active', status: 'executing', exitCode: 0 },
    ],
    dir
  );
  assert.equal(audit.attempts[0].session, 'first');
  assert.equal(audit.attempts[0].outcome, 'failed');
  assert.equal(audit.attempts[0].bot.length, 1);
  assert.equal(audit.attempts[1].outcome, 'stopped');
  assert.equal(audit.attempts[2].outcome, 'executing');
  assert.equal(audit.coverage.missingWorkerLogs, 3);
  assert.doesNotMatch(JSON.stringify(audit), /SECRET/);
});

test('expired successful and failed executions retain their outcomes and show incomplete evidence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'expired-4446-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'executions.lino'), '');
  const events = [0, 5].flatMap(exitCode => [
    { type: 'track', sessionName: 's' + exitCode, sessionInfo: { executionUuid: 'e' + exitCode } },
    { type: 'complete', sessionName: 's' + exitCode, status: 'executed', exitCode },
  ]);
  await writeFile(join(dir, 'sessions-events.jsonl'), events.map(e => JSON.stringify(e)).join('\n'));
  const { audit, degraded } = readManagerAudit(dir);
  assert.equal(degraded, true);
  assert.equal(audit.coverage.incomplete, true);
  assert.deepEqual(
    audit.attempts.map(a => [a.execution, a.source, a.outcome, a.attempt]),
    [
      ['e0', 'journal', 'succeeded', null],
      ['e5', 'journal', 'failed', null],
    ]
  );
  assert.equal((await readLaunchFailedEvents({ dir })).length, 1);
});

test('rotated bot logs count a repeated follower warning only once in totals as well as per attempt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rotated-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const line = '2026-12-26T02:00:00Z execution sendMessage failed SECRET';
  await writeFile(join(dir, 'telegram-bot.log'), line);
  await writeFile(join(dir, 'telegram-bot.log.1'), line + '\n2026-12-26T02:00:01Z execution sendMessage failed SECRET');
  const { bot, attempts } = await auditAttempts([{ uuid: 'execution', exitCode: 0 }], dir);
  const total = rows => rows.reduce((n, row) => n + (row.observations.delivery ?? 0), 0);
  assert.equal(total(attempts[0].bot), 2);
  assert.equal(total(bot), 2);
  assert.equal(
    bot.reduce((n, row) => n + row.repeated, 0),
    1
  );
});

test('a missing launch session cannot hide an earlier failure or duplicate the same expired attempt', async () => {
  const event = { executionUuid: 'record', sessionName: 'previous', exitCode: 1, status: 'failed', ts: '2026-12-26T02:00:00Z' };
  const { attempts } = await auditAttempts([{ uuid: 'record', exitCode: 0 }], '/nonexistent', 'available', [event, { ...event }]);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].outcome, 'failed');
  assert.equal(attempts[1].attempt, null);
  assert.equal(attempts[1].possibleOverlap, true);
  const expired = await auditAttempts([], '/nonexistent', 'available', [event, { ...event }, { ...event, sessionName: 'next', exitCode: 0, status: 'executed' }]);
  assert.deepEqual(
    expired.attempts.map(a => a.outcome),
    ['failed', 'succeeded']
  );
});

test('log preview keeps ambiguous matches apart from confirmed IDs, cancellations and unrelated commands', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'preview-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = 'https://github.com/org/repo';
  const run = async (name, ...events) => {
    const file = join(dir, name);
    await writeFile(file, ['/queue: SolveQueue initialized with separate tool queues', ...events].map(event => '[VERBOSE] ' + event).join('\n'));
    return file;
  };
  const queue = (id, url = target) => '/queue: Enqueued: [solve-' + id + '] ' + url + ' (queued) to codex queue';
  const previous = await run('previous', queue('original'), queue('same'), queue('collision'), queue('ambiguous'), '/auth raw text: /auth ' + target + '3 sensitive-input', queue('local', target + '3'), '/queue: Cancelled queued item: ???');
  const current = await run('current', queue('same'), queue('collision', target + '2'), queue('other', target + '3'), '/queue: Cancelled queued item: [solve-other] ' + target + '3 (cancelled) from codex queue', queue('maybe'));
  const args = ['src/hive-manager/task/recover-queue.mjs', '--previous', previous, '--current', current];
  const preview = JSON.parse(execFileSync(process.execPath, [...args, '--include-commands']));
  assert.doesNotMatch(JSON.stringify(preview), /sensitive-input/);
  assert.deepEqual(
    preview.pending.map(entry => entry.id),
    ['solve-local']
  );
  assert.deepEqual(
    preview.unresolved.map(entry => entry.id),
    ['solve-original', 'solve-collision', 'solve-ambiguous']
  );
  assert.match(preview.warnings.join(' '), /Unparsed queue event/);
  assert.equal(preview.complete, false);
  const safe = JSON.parse(execFileSync(process.execPath, args));
  assert.ok([...safe.unresolved, ...safe.pending].every(entry => !('command' in entry)));
});

test('out-of-order cleanup joins the named execution even when the session name is reused', async () => {
  const track = (executionUuid, completionExitCode) => ({ type: 'track', sessionName: 'same', sessionInfo: { executionUuid, completionExitCode, completionStatus: completionExitCode ? 'failed' : 'finished', queueItemId: executionUuid, resolvedPullRequestUrl: 'https://github.com/a/b/pull/' + (completionExitCode + 1) } });
  const cleanup = executionUuid => ({ type: 'complete', sessionName: 'same', status: 'launch-failed', reason: 'retained-container-removed', executionUuid });
  const rows = [track('prior', 1), track('current', 0), cleanup('prior'), cleanup('unknown'), cleanup('current')];
  const readFile = async () => rows.map(row => JSON.stringify(row)).join('\n');
  const events = await readLaunchFailedEvents({ fsImpl: { promises: { readFile } } });
  assert.deepEqual(
    events.map(row => [row.executionUuid, row.exitCode, row.status, row.queueItemId, row.resolvedPullRequestUrl]),
    [
      ['prior', 1, 'failed', 'prior', 'https://github.com/a/b/pull/2'],
      ['unknown', null, 'unknown', undefined, undefined],
    ]
  );
});
test('structurally invalid journal rows make coverage partial without replacing valid tracking data', async () => {
  const coverage = {};
  const rows = [null, {}, { type: 'track', sessionName: 'one', sessionInfo: { executionUuid: 'prior' } }, { type: 'track', sessionName: 'one', sessionInfo: [] }, { type: 'complete', sessionName: 'one', status: 'launch-failed' }];
  const readFile = async () => rows.map(row => JSON.stringify(row)).join('\n');
  const [event] = await readLaunchFailedEvents({ coverage, fsImpl: { promises: { readFile } } });
  assert.deepEqual(coverage, { state: 'partial', malformed: 3, omitted: 0 });
  assert.equal(event.executionUuid, 'prior');
});

test('a Docker log pipe must feed the right launcher capture, log and attempt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'follower-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const since = '2026-12-30T00:00:00Z';
  const task = { options: { isolated: 'docker', sessionName: 'session' }, attempt: { number: 3, startedAt: since }, logPath: '/logs/work.log' };
  const processEntry = async (pid, comm, args, fd, pipe) => {
    const dir = join(root, pid);
    await mkdir(join(dir, 'fd'), { recursive: true });
    await writeFile(join(dir, 'comm'), comm + '\n');
    await writeFile(join(dir, 'cmdline'), args.join('\0') + '\0');
    await symlink(pipe, join(dir, 'fd', fd));
  };
  await processEntry('201', 'docker', ['docker', 'logs', '-f', '--timestamps', '--since', since, 'session'], '1', 'pipe:[11]');
  assert.equal(isFollowed(task, await activeFollowers(root)), false);
  const capture = ['node', '/opt/start-command/src/lib/detached-output.js', task.logPath, '3', since];
  await processEntry('202', 'node', capture, '0', 'pipe:[12]');
  assert.equal(isFollowed(task, await activeFollowers(root)), false);
  await processEntry('203', 'node', capture, '0', 'pipe:[11]');
  await processEntry('204', 'docker', ['docker', 'logs', '-f', 'session'], '1', '/logs/other.log');
  const followers = await activeFollowers(root);
  assert.equal(isFollowed(task, followers), true);
  for (const change of [{ logPath: '/logs/other.log' }, { attempt: { number: 2, startedAt: since } }, { attempt: { number: 3, startedAt: '2026-12-29T00:00:00Z' } }]) {
    assert.equal(isFollowed({ ...task, ...change }, followers), false);
  }
});

test('an existing follower cannot hide a stopped task, a pause or an unconfirmed watcher spawn', () => {
  const records = ['old', 'paused', 'active', 'other'].map(uuid => ({ uuid, options: { isolated: 'docker', sessionName: uuid }, logPath: '/logs/' + uuid }));
  const followers = new Map(records.slice(0, 3).map(record => [record.uuid, [{ output: record.logPath }]]));
  const launched = [];
  const resume = (store, { startWatcher }) => {
    const executions = store.getExecuting().map(({ uuid, logPath }) => {
      if (uuid === 'old') return { uuid, state: 'exited', action: 'reconciled' };
      if (uuid === 'paused') return { uuid, state: 'paused', action: 'paused' };
      startWatcher(uuid, 'keep', logPath, uuid, {});
      return { uuid, state: 'running', action: 'reattached' };
    });
    return { success: true, output: JSON.stringify({ count: executions.length, executions }) };
  };
  const result = reconcileWatchers({ getExecuting: () => records }, followers, resume, name => {
    launched.push(name);
    return false;
  });
  assert.deepEqual(launched, ['other']);
  assert.deepEqual(
    result.executions.map(item => item.action),
    ['reconciled', 'paused', 'running', 'unknown']
  );
});

test('the pinned launcher verifies watcher ownership even with a matching log reader', async () => {
  const task = { uuid: 'task', options: { isolated: 'docker', sessionName: 'runner' }, logPath: '/logs/task' };
  const store = { getExecuting: () => [task] };
  const scan = () => new Map([['runner', [{ output: task.logPath }]]]);
  const resume = (_, { startWatcher }) => {
    const receipt = startWatcher('runner', 'keep', task.logPath, task.uuid, {});
    return { success: true, output: JSON.stringify({ executions: [{ uuid: task.uuid, action: receipt ? 'reattached' : 'unknown' }] }) };
  };
  const start = () => false;
  const run = version => reconcileInstalled({ name: 'start-command', version }, store, resume, start, scan);
  assert.equal((await run('1.2.1')).executions[0].action, 'running');
  assert.equal((await run('1.2.2')).executions[0].action, 'unknown');
  assert.equal((await run('1.2.3')).executions[0].action, 'unknown');
  assert.equal((await run('1.2.4')).executions[0].action, 'unknown');
  await assert.rejects(reconcileInstalled({ name: 'other' }, store, resume, start, scan), /Unexpected launcher/);
});

test('startup reports unknown watcher outcomes without dropping the durable session replay', async () => {
  const { resumeSessionsOnLaunch } = await import('../src/lib/telegram/state/lifecycle.mjs');
  for (const result of [undefined, { success: false, error: 'store unavailable', executions: [{ action: 'reattached' }] }, { success: true, executions: [{ action: 'paused' }, { action: 'unknown' }] }]) {
    const messages = [];
    const state = await resumeSessionsOnLaunch({ botStartTime: 1, logger: { event() {}, error() {} }, reconcileIsolationSessions: async () => result, resumeTrackedSessions: async () => ({ resumed: [{ sessionName: 'session' }], skipped: [] }), consoleImpl: { log: () => {}, error: message => messages.push(message) } });
    assert.equal(state.resumed.length, 1);
    assert.equal(state.reconciliation.reattached, 0);
    assert.equal(messages.length, 1);
    if (result?.success) {
      assert.equal(state.reconciliation.unknown, 1);
      assert.equal(state.reconciliation.paused, 1);
    } else assert.ok(state.reconciliation.error);
  }
});
