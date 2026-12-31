/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { controllerStatus } from '../src/lib/telegram/solve/queue-command.mjs';
import { correlatedEvents, eventLines } from '../src/hive-manager/task/lib/correlated-events.mjs';
import { summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';
import { formatLogLine } from '../src/lib/telegram/state/logger.mjs';

test('controller excerpts use inclusive UTC bounds, distinguish mentions and withhold private payloads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'controller-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const task = { uuid: 'worker-1', sessionName: 'session-1' };
  const attempt = { number: 1, startedAt: '2026-12-26T00:05:00Z', finishedAt: '2026-12-26T00:06:00Z' };
  await writeFile(join(dir, 'telegram-bot-20261226.log'), ['2026-12-25T23:59:59Z INFO worker-1 SECRET', '2026-12-26T00:00:00Z INFO EVENT session_tracked {"sessionName":"session-1","token":"SECRET"}', 'bad-time INFO SECRET', '2026-12-26T00:11:00Z WARN another session mentioned worker-1 SECRET', '2026-12-26T00:11:00.001Z INFO worker-1 SECRET', '2026-12-26T00:04:00Z INFO EVENT session_completed {"sessionName":"session-10"}'].join('\n'));
  await writeFile(join(dir, 'orchestrator.log'), '2026-12-26T00:06:00Z unrelated');
  const result = await correlatedEvents(task, attempt, { dir });
  assert.deepEqual(
    result.sources[0].events.map(e => e.scope),
    ['owned', 'mention']
  );
  assert.equal(result.sources[0].malformed, 1);
  assert.equal(result.sources[1].state, 'no related entries');
  assert.equal(result.sources[2].state, 'missing');
  assert.doesNotMatch(JSON.stringify(result) + eventLines(result).join('\n'), /SECRET|session-1|worker-1/);
  await writeFile(join(dir, 'root.log'), Array.from({ length: 40 }, (_, i) => '2026-12-26T00:06:' + String(i).padStart(2, '0') + 'Z heartbeat').join('\n'));
  assert.equal((await correlatedEvents(task, attempt, { dir })).sources[2].truncated, true);
  assert.match(formatLogLine('info', 'hello\nworld'), /\n\d{4}-.*Z INFO/);
  assert.match(controllerStatus({ orchestratorStatus: 'online' }, { sessions: 0, handlers: 1, background: 2 }), /sessions 0 .*background jobs 2\nOrchestrator online/);
});

test('one turn is not delivery evidence and provider retries are distinct from failed tool calls', () => {
  const text = ['{"type":"turn.started"}', '{"type":"error","message":"Reconnecting... 1/5"}', '{"type":"item.completed","item":{"type":"command_execution","exit_code":1,"command":"gh pr diff exhausted"}}', 'gh pr diff exhausted after 3 attempts'].join('\n');
  const summary = summarizeTaskEvidence({ available: true, text }, { exitCode: 0 });
  assert.equal(summary.possibleFalseSuccess, false);
  assert.equal(summary.confirmedSuccess, undefined);
  assert.equal(summary.failedCommands, 1);
  assert.equal(summary.reconnects, 1);
  assert.equal(summary.githubRetryExhaustions, 1);
});

test('bounded repair of a split completion does not consume another event or count a quoted result', () => {
  const text = ['{"type":"item.completed","item":{"type":"mcp_tool_call","server":"playwright","tool":"navigate",', '2026-12-26T00:05:00Z [STDOUT] "status":"failed"}}', '{"type":"item.completed","item":', '{"type":"item.completed","item":{"type":"mcp_tool_call","server":"playwright","tool":"navigate","status":"completed"}}', '{"type":"item.completed","item":{"type":"command_execution","command":"probe","exit_code":1}}', 'echo {"type":"item.completed","item":{"type":"command_execution","command":"probe","exit_code":1}}'].join('\n');
  const result = summarizeTaskEvidence({ available: true, text }, { exitCode: 0 });
  assert.equal(result.failedCommands, 1);
  assert.deepEqual(result.toolEvidence, { failedTools: 1, splitEvents: 1, incompleteEvents: 1, recoveredActions: 1, unconfirmedActions: 1 });
  assert.equal(result.possibleFalseSuccess, false);
});

test('provider diagnostics preserve resume correlation without exporting turn identifiers or nested payloads', () => {
  const prefix = '[STDERR] 2026-12-26T15:23:57.000Z WARN codex_app_server_protocol::protocol::thread_history: ';
  const drop = prefix + 'dropping turn-scoped item for unknown turn id turn_id=private-turn item_id=private-';
  const text = ['{"type":"thread.started","resumed":true}', drop + '1', drop + '2', drop + '1', prefix + 'analytics queue full', prefix + 'statsig flush failed', prefix + 'refresh models timed out', prefix + 'model cache TTL invalid', prefix + 'required MCP startup failed', prefix + 'WebSocket failed', prefix + 'responses_retry: retrying response stream', JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: drop + '3' } })].join('\n');
  const result = summarizeTaskEvidence({ available: true, text }, { exitCode: 0 });
  assert.deepEqual(result.providerEvidence, { unknownTurnDrops: 3, dropsDuringResume: 3, distinctDroppedTurns: 1, distinctDroppedPairs: 2, analyticsWarnings: 1, statsigWarnings: 1, modelRefreshTimeouts: 1, invalidCacheTtl: 1, requiredMcpWarnings: 1, webSocketWarnings: 1 });
  assert.equal(result.providerRetries, 1);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
  assert.equal(result.possibleFalseSuccess, false);
});

test('paired quota records and a replay are distinct from fallback, turn recovery and terminal success', () => {
  const pair = ['{"type":"turn.started","turn_id":"private-turn"}', '{"type":"error","message":"Usage limit reached"}', '{"type":"turn.failed","error":{"message":"failed"}}'];
  const text = [...pair, ...pair, '{"type":"error","message":"falling back to HTTP"}', '{"type":"turn.completed"}'].join('\n');
  const result = summarizeTaskEvidence({ available: true, text }, { exitCode: 1 });
  assert.deepEqual(result.providerEvidence, { quotaFailureRecords: 2, distinctQuotaFailures: 1, httpFallbackEvents: 1, laterTurnCompleted: true });
  assert.equal(result.confirmedSuccess, undefined);
});

import { createBotLogger } from '../src/lib/telegram/state/logger.mjs';
import { observeRootOutput } from '../src/lib/telegram/state/root-events.mjs';
import { observeMemory } from '../src/lib/sessions/memory-report.mjs';

test('retain live OOM evidence and recovery phases without treating quoted errors as events', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'memory-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const bot = createBotLogger({ dir, mirrorConsole: false, now: () => new Date('2026-12-26T00:05:15Z') });
  const session = { executionUuid: 'worker-1' };
  const output = [];
  const logEvent = (type, data) => {
    output.push(type);
    bot.event(type, data);
  };
  for (const oomKills of [1, 1, 2]) observeMemory(session, { cgroupMemory: { oomKills } }, { running: true, logEvent });
  bot.event('session_recovery_lifecycle', { executionUuid: 'worker-1', kind: 'container', attempt: 1, phase: 'running', reason: 'ECONNRESET PRIVATE' });
  bot.event('unknown_event', { executionUuid: 'worker-1', reason: 'session_completed PRIVATE' });
  await bot.flush();
  const window = await correlatedEvents({ uuid: 'worker-1' }, { number: 2, startedAt: '2026-12-26T00:05:00Z', finishedAt: '2026-12-26T00:06:00Z' }, { dir });
  const text = eventLines(window).join('\n');
  assert.match(text, /owned session_recovery_lifecycle .*phase=running .*recovery=1/);
  assert.deepEqual(output, ['session_oom_observed', 'session_oom_observed']);
  assert.match(text, /owned session_oom_observed .*oomKills=2/);
  assert.doesNotMatch(text, /session_completed|ECONNRESET|PRIVATE|worker-1/);
});

test('real controller writers correlate a queue launch and transport error across a boot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'boot-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const options = { dir, mirrorConsole: false, bootId: 'a012abcd-1234', now: () => new Date('2026-12-26T00:05:15Z') };
  const bot = createBotLogger(options);
  const root = createBotLogger({ ...options, baseName: 'root' });
  bot.event('queue_started', { executionUuid: 'worker-1', queueId: 'private-item' });
  bot.heartbeat({ handlers: { running: 1, background: { running: 2 } } });
  observeRootOutput(root, 'editMessageText failed PRIVATE ECONNRESET\nSECRET');
  await bot.flush();
  await root.flush();
  const window = await correlatedEvents({ uuid: 'worker-1' }, { number: 1, startedAt: '2026-12-26T00:05:00Z', finishedAt: '2026-12-26T00:06:00Z' }, { dir });
  const text = eventLines(window).join('\n');
  assert.match(text, /telegram owned queue_started boot=a012abcd/);
  assert.match(text, /root context transport_warning boot=a012abcd operation=editMessageText reason=ECONNRESET/);
  assert.match(text, /handlers=1 background=2/);
  assert.doesNotMatch(text, /SECRET|PRIVATE|private-item|worker-1/);
});

test('successful Pay3flow recovery separates a launcher heap hint from the actual exit', async () => {
  const { reportRecoveryLifecycle } = await import('../src/lib/sessions/recovery-lifecycle.mjs');
  const { normalizeLauncherEvidence } = await import('../src/lib/runtime/child-exit.mjs');
  const { linkedTaskList } = await import('../src/hive-manager/task/lib/session-evidence.mjs');
  const exitReason = 'memory-exhaustion (v8-heap-limit)';
  const statusResult = { exitCode: 0, exitReason, memoryExhausted: true, oomKilled: false, cgroupMemory: { oomKills: 0 } };
  let event;
  await reportRecoveryLifecycle({
    sessionInfo: { killRecoveryResumed: true },
    sessionName: 'test',
    statusResult,
    running: false,
    exitCode: 0,
    phase: 'completed',
    attempt: 2,
    logEvent: (_, details) => {
      event = details;
    },
  });
  assert.equal(event.phase, 'completed');
  assert.equal(event.reason, null);
  assert.equal(event.launcherMemoryHint, 'successful-exit');
  assert.equal(normalizeLauncherEvidence({ ...statusResult, exitCode: 134 }).exitReason, exitReason);
  assert.equal(normalizeLauncherEvidence({ ...statusResult, exitCode: 1, memoryExhaustedReason: '[STDOUT] {"command":"V8"}' }).launcherMemoryHint, 'quoted-output');
  const text = linkedTaskList('Executions\nExecution Status\nExit Code: 0\nExit Reason: ' + exitReason + '\nExecution Status\nExit Code: 134\nExit Reason: ' + exitReason, new Map());
  assert.equal(text.match(/Exit Reason/g).length, 1);
  assert.match(text, /launcherMemoryHint/);
});

test('request previews, quoted errors and optional MCP failures retain their meaning', () => {
  const alerts = [];
  observeRootOutput({ event: (_, data) => alerts.push(data) }, ['[telegram-send] sendMessage → chat=1 message=429 chars=55 text="ok"', 'editMessageText text="failed ECONNRESET"', 'getUpdates HTTP 429 Too Many Requests', 'sendMessage failed ECONNRESET'].join('\n'));
  assert.deepEqual(alerts, [
    { operation: 'getUpdates', reason: '429' },
    { operation: 'sendMessage', reason: 'ECONNRESET' },
  ]);
  const summary = summarizeTaskEvidence({ available: true, text: 'WARN codex_core::mcp: optional mcp startup failed, not required' }, { exitCode: 0 });
  assert.equal(summary.providerEvidence.mcpWarnings, 1);
  assert.equal(summary.providerEvidence.requiredMcpWarnings, undefined);
});

test('short topic IDs and container labels correlate without overriding conflicting execution IDs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'labels-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const task = { uuid: 'execution-a', chatId: -12345, threadId: 1 };
  const startedAt = '2026-12-26T00:05:00Z';
  const labels = { 'start-command.uuid': task.uuid };
  const rows = [{ chatId: -12345, messageThreadId: 1 }, { chatId: -12345, messageThreadId: 2 }, { containerLabels: labels }, { executionUuid: 'execution-b', labels }];
  await writeFile(join(dir, 'root.log'), rows.map((row, i) => new Date(Date.parse(startedAt) + i).toISOString() + ' INFO EVENT session_tracked ' + JSON.stringify(row)).join('\n'));
  const report = await correlatedEvents(task, { number: 1, startedAt, finishedAt: startedAt }, { dir });
  assert.deepEqual(
    report.sources[2].events.map(event => event.scope),
    ['mention', 'owned', 'mention']
  );
  assert.doesNotMatch(JSON.stringify(report), /execution-a|-12345/);
});

test('structured delivery failures retain the transport reason without recording IDs or treating unchanged edits as errors', async t => {
  const { recordDelivery } = await import('../src/lib/telegram/delivery.mjs');
  const alerts = [];
  t.mock.method(console, 'log', chunk => observeRootOutput({ event: (name, data) => alerts.push([name, data]) }, chunk));
  recordDelivery('editMessageText', 'uncertain', { error: { code: 'ECONNRESET' }, id: 'secret' });
  recordDelivery('sendMessage', 'throttled', { error: { response: { error_code: 429 } }, id: 'secret' });
  recordDelivery('sendMessage', 'acknowledged', { verbose: true, id: 'ECONNRESET' });
  recordDelivery('editMessageText', 'unchanged', { error: { response: { error_code: 400 } } });
  console.log('[telegram-delivery] {"operation":"getUpdates","outcome":"uncertain","code":"ECONNRESET private"}');
  console.log('[telegram-delivery] {"operation":"getUpdates",');
  assert.deepEqual(alerts, [
    ['transport_warning', { operation: 'editMessageText', reason: 'ECONNRESET' }],
    ['transport_warning', { operation: 'sendMessage', reason: '429' }],
  ]);
});

test('C# 155 correlates the exact exit through history settlement and delivery 16m58s later', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'settlement-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const task = { uuid: '5cc16c2f-30bf-4a83-8e8e-4dae4dbad7dc', sessionName: '82f7ff51-4f03-4a77-9ca4-7cd9fca49cce' };
  const at = time => '2026-12-31T' + time + '.000Z';
  const endedAt = at('09:52:13');
  const attempt = { number: 1, startedAt: at('09:00:00'), finishedAt: endedAt };
  const event = (time, name, fields) => at(time) + ' INFO EVENT session_' + name + ' ' + JSON.stringify({ executionUuid: task.uuid, endedAt, ...fields });
  const databases = ['state_5.sqlite', 'thread_history_1.sqlite', 'turn_metadata_1.sqlite', 'private'].map((name, i) => ({ name, durationMs: 12, finishedAt: at(['10:04:12', '10:05:06', '10:09:08', '10:09:08'][i]) }));
  await writeFile(join(dir, 'telegram-bot-20261231.log'), [event('09:52:14', 'terminal_observed', { exitCode: 1, detectedAt: at('09:52:14') }), event('10:09:08', 'history_finalized', { queueMs: 430, ticketMs: 400, lockWaitMs: 30, holdMs: 800000, outcome: 'merged', databases }), event('10:09:09', 'history_finalized', { endedAt: at('09:52:12') }), event('10:09:10', 'completion_notified', { executionUuid: 'other', sessionName: task.sessionName }), event('10:09:11', 'completion_notified', { notifiedAt: at('10:09:11'), deliveryMs: 44 })].join('\n'));
  const result = await correlatedEvents(task, attempt, { dir });
  const events = result.sources[0].events;
  assert.equal(events.length, 3);
  assert.equal(events[0].exitCode, 1);
  assert.deepEqual([events[1].ticketMs, events[1].lockWaitMs, events[1].holdMs], [400, 30, 800000]);
  assert.equal(events[1].thread_historyFinishedAt, at('10:05:06'));
  assert.equal(events[2].notificationDelayMs, 1018000);
  assert.equal(events[2].deliveryMs, 44);
  assert.doesNotMatch(eventLines(result).join(' '), /private/);
});

test('C# 155 retains the original #152 hold and checked head without copying the declaration', () => {
  const attempt = { exitCode: 1, solveDecision: { decision: 'incomplete', mergeStop: 'merge_prerequisite', checkedHeadSha: '206acda500627d21a5b60d8fae47cace0c3bba70', at: '2026-12-31T09:52:12Z' } };
  const detail = 'Declared in the pull request description: "* #152. SECRET prerequisite annotation" — [link-foundation/csharp-ai-driven-development-pipeline-template#152](https://github.com/link-foundation/csharp-ai-driven-development-pipeline-template/issues/152) is open';
  const notice = '⚠️  AUTO-MERGE HELD BACK: 1 declared merge prerequisite(s) are not met yet.\n- ' + detail + '** (`merge_prerequisite`)';
  for (const text of [notice, '[HIVE-MIND PREREQUISITE] pull request description #152 open']) {
    const evidence = summarizeTaskEvidence({ available: true, text }, attempt);
    assert.equal(evidence.stopOutcome.reason, 'merge_prerequisite');
    assert.deepEqual(evidence.prerequisites, [{ source: 'pull request description', number: 152, state: 'open' }]);
    assert.doesNotMatch(JSON.stringify(evidence), /SECRET/);
  }
  assert.equal(summarizeTaskEvidence({ available: false }, attempt).stopOutcome.reason, 'merge_prerequisite');
  assert.equal(summarizeTaskEvidence({ available: true, text: notice }, { exitCode: 1 }).stopOutcome.reason, 'merge_prerequisite');
  assert.equal(summarizeTaskEvidence({ available: true, text: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: notice } }) }, { exitCode: 1 }).stopOutcome, undefined);
});

test('623120e9 exit zero preserves a memory warning and separates telemetry, permissions and attachment evidence', async () => {
  const warnings = ['⚠️ Codex public pricing estimate unavailable: Model pricing not found in models.dev API', "⚠️  Playwright MCP 'mcp list' probe was inconclusive (exit=timeout)", 'ℹ️ Note: Could not assign (no permission)', '- `.pre-commit-config.yaml` is present, but the `pre-commit` tool is not installed', '⚠️  SECURITY WARNING: --attach-logs is ENABLED', '⚠️  Workflow push rejected: the credential cannot create or update SECRET', '❌ Error running gh-upload-log: Credential sanitization failed at block 50', '⚠️  Final log attachment did not succeed (see messages above)', 'WARN codex_core: `model_reasoning_summary` is deprecated', 'WARN codex_core: service_tier is deprecated', 'WARN codex_core: model_reasoning_effort is deprecated', 'WARN codex_core: falling back to bundled model catalog', 'WARN codex_core: analytics delivery failed'];
  const nested = JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', id: 'test', exit_code: 0, aggregated_output: warnings.join('\n') + '\nAssertionError: analytics delivery failed' } });
  const evidence = summarizeTaskEvidence({ available: true, text: [...warnings, nested].join('\n') }, { exitCode: 0, cgroupMemory: { oomEvents: 1, oomKills: 1 } });
  assert.equal(evidence.signature, undefined);
  assert.match(evidence.memoryWarning, /Recovery unknown/);
  assert.deepEqual(evidence.providerEvidence, { unsupportedPricing: 1, browserProbeInconclusive: 1, assignmentDenied: 1, hooksUnavailable: 1, attachmentPrivacyWarnings: 1, workflowRejectionNotices: 1, sanitizerBlocks: 1, attachmentFailures: 1, deprecatedSettings: 3, catalogueFallbacks: 1, analyticsWarnings: 1 });
  const { auditSegment } = await import('../src/hive-manager/task/lib/incident-audit.mjs');
  const audit = auditSegment({ available: true, text: nested }, 'worker');
  assert.deepEqual(audit.signals, {});
  assert.deepEqual(audit.observations, {});
  assert.doesNotMatch(JSON.stringify(evidence), /SECRET/);
});

test('missing launch and disappearance after observation remain distinct in reports', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'backend-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const phases = ['launch-unobserved', 'terminal-disappearance', 'private'];
  await writeFile(join(dir, 'telegram-bot-20261231.log'), phases.map((backendPhase, i) => '2026-12-31T09:00:0' + i + 'Z INFO EVENT session_terminal_observed ' + JSON.stringify({ executionUuid: 'worker', backendPhase })).join('\n'));
  const result = await correlatedEvents({ uuid: 'worker' }, { number: 1, startedAt: '2026-12-31T08:00:00Z', finishedAt: '2026-12-31T09:00:03Z' }, { dir });
  assert.deepEqual(
    result.sources[0].events.map(e => e.backendPhase),
    [...phases.slice(0, 2), undefined]
  );
});
