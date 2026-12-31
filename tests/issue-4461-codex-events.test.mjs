/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexEventObservers, parseCodexExecJsonOutput } from '../src/lib/agents/tools/codex.mjs';

const parse = (...events) => parseCodexExecJsonOutput(events.map(event => JSON.stringify(event)).join('\n'), {}, 'gpt-5.5');

test('invalid token fields do not count as observations or hide valid aliases', () => {
  const { tokenUsage } = parse({ type: 'turn.completed', usage: { input_tokens: null, output_tokens: -2, reasoning_tokens: 0.5, cached_input_tokens: [8], cache_write_tokens: Number.MAX_SAFE_INTEGER + 1, input_tokens_details: { cached_tokens: 8, cache_creation_tokens: 0 } } });
  assert.deepEqual(tokenUsage.tokenFieldAvailability, { inputTokens: false, outputTokens: false, reasoningTokens: false, cacheReadTokens: true, cacheWriteTokens: true });
  assert.equal(tokenUsage.totalTokens, 8);
  assert.equal(tokenUsage.reasoningTokens, 0);
});

test('anonymous commands stay independent and late starts cannot erase failure evidence', () => {
  const item = { type: 'command_execution', command: 'git status', status: 'failed', exit_code: 1 };
  const completed = { type: 'item.completed', item };
  const { commandExecutions } = parse(completed, completed, { ...completed, item: { ...item, id: 'one' } }, { type: 'item.started', item: { type: 'command_execution', id: 'one', status: 'in_progress' } });
  assert.equal(commandExecutions.length, 3);
  assert.equal(commandExecutions[2].exitCode, 1);
  assert.equal(commandExecutions[2].status, 'failed');
});

test('an empty turn failure remains authoritative after a previous completion', async () => {
  const { getCodexErrorEventSummary } = await import('../src/lib/agents/codex/health.mjs');
  const state = parse({ type: 'turn.completed' }, { type: 'turn.started' }, { type: 'turn.failed' });
  assert.equal(getCodexErrorEventSummary(state).hasError, true);
  assert.match(getCodexErrorEventSummary(state).message, /failed/u);
});

test('a plugin rejection remains blocking until a file change completed', async () => {
  const { getCodexPluginProvisioningHealth } = await import('../src/lib/agents/codex/health.mjs');
  const check = (status, changes) => getCodexPluginProvisioningHealth({ pluginInstallRejections: [{}], fileChanges: [{ status, changes }] }).healthy;
  const changes = [{ path: 'src/test.mjs', kind: 'update' }];
  for (const status of ['failed', 'in_progress', null]) assert.equal(check(status, changes), false);
  assert.equal(check('completed', []), false);
  assert.equal(check('completed', changes), true);
});

test('invalid compaction status cannot create a boundary or change a limit', async () => {
  const { parseCodexDiagnosticLine } = await import('../src/lib/agents/codex/runtime/diagnostics.mjs');
  const usage = { compactifications: [], contextLimit: 1024 };
  const prefix = 'codex_otel.log_only: event.name="codex.api_request" endpoint="/responses/compact" ';
  for (const value of ['200oops', 'broken', '500', '200.5']) parseCodexDiagnosticLine(prefix + 'http.response.status_code=' + value + ' context_window=4096oops', usage);
  assert.deepEqual(usage, { compactifications: [], contextLimit: 1024 });
  parseCodexDiagnosticLine(prefix + 'http.response.status_code=200', usage);
  assert.equal(usage.compactifications.length, 1);
});

test('a denial naming ENOENT remains visible and raw filesystem diagnostics stay private', async () => {
  const { describeCodexLastMessageOutcome } = await import('../src/lib/agents/codex/runtime/run-diagnostics.mjs');
  const { createCodexStderrLog } = await import('../src/lib/agents/codex/stderr-log.mjs');
  const error = Object.assign(new Error('EACCES reading /private-canary/ENOENT'), { code: 'EACCES' });
  const outcome = describeCodexLastMessageOutcome({ readError: error, runFailed: true });
  assert.equal(outcome.options.level, 'warning');
  const trace = createCodexStderrLog({
    tracePath: 'diagnostic.log',
    append: () => {
      throw error;
    },
  });
  trace.write('2026-09-24T19:00:00.1Z INFO test\n');
  for (const message of [outcome.message, trace.end().join(' ')]) {
    assert.match(message, /EACCES/u);
    assert.doesNotMatch(message, /private-canary/u);
  }
});

test('trace appends refuse linked files and create private logs', async t => {
  const { createCodexStderrLog } = await import('../src/lib/agents/codex/stderr-log.mjs');
  const { mkdtemp, writeFile, readFile, link, symlink, stat, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'codex-trace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'target');
  await writeFile(target, 'untouched', { mode: 0o600 });
  for (const kind of [link, symlink, null]) {
    const tracePath = join(dir, kind?.name ?? 'private');
    if (kind) await kind(target, tracePath);
    const trace = createCodexStderrLog({ tracePath });
    trace.write('2026-09-24T19:00:00.1Z INFO test\n');
    const result = trace.end().join(' ');
    if (kind) assert.match(result, /left out/);
    else {
      assert.match(result, /written to/);
      assert.equal((await stat(tracePath)).mode & 0o077, 0);
      assert.match(await readFile(tracePath, 'utf8'), /INFO test/);
    }
    assert.equal(await readFile(target, 'utf8'), 'untouched');
  }
});

test('Codex dispatches each stdout event to both observers despite handler failures and a final unterminated line', async () => {
  const interactive = [],
    progress = [],
    retries = [],
    messages = [];
  const observers = createCodexEventObservers({
    interactiveHandler: {
      processEvent(data) {
        interactive.push(data.type);
        throw new Error('private-interactive');
      },
    },
    progressMonitor: {
      async processStreamEvent(data) {
        progress.push(data.type);
        if (data.type !== 'turn.completed') throw new Error('private-progress');
      },
    },
    log: async message => messages.push(message),
    observeRetry: data => retries.push(data.type),
  });
  let state = {};
  for (const [source, output] of [
    ['stdout', 'null\nnot JSON\n{"type":"thread.started"}\n{"type":"turn.started"}\n'],
    ['stderr', '{"type":"turn.failed"}'],
    ['stdout', '{"type":"turn.completed"}'],
  ]) {
    state = parseCodexExecJsonOutput(output, state, 'gpt-5.5', { source, onEvent: observers.observe });
    await observers.flush();
  }
  await observers.flush();
  for (const seen of [interactive, progress, retries]) assert.deepEqual(seen, ['thread.started', 'turn.started', 'turn.completed']);
  assert.equal(messages.length, 2);
  assert.match(messages[0], /interactive.*unverified/i);
  assert.match(messages[1], /progress.*unverified/i);
  assert.doesNotMatch(messages.join(' '), /private/);
  assert.equal(state.telemetryEventCounts['turn.failed'], 1);
});
